/**
 * Video Player Component
 * Handles HLS video playback with custom controls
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

    /**
     * Initialize custom video controls for mobile
     */
    /**
     * Initialize custom video controls
     */
    initCustomControls() {
        // Elements
        this.controlsOverlay = document.getElementById('player-controls-overlay');
        this.loadingSpinner = document.getElementById('player-loading');

        // iOS Safari: detect and compensate for floating bottom toolbar
        const updateIosUiBottom = () => {
            let uiBottom = 0;
            if (window.visualViewport) {
                const vv = window.visualViewport;
                uiBottom = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
            }
            document.documentElement.style.setProperty('--ios-ui-bottom', uiBottom + 'px');
        };

        updateIosUiBottom();

        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', updateIosUiBottom);
            window.visualViewport.addEventListener('scroll', updateIosUiBottom);
        } else {
            window.addEventListener('resize', updateIosUiBottom);
        }

        // iOS: use custom --vh unit to avoid 100vh issues with dynamic toolbar
        const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent);
        if (isIOS && this.container) {
            const vh = window.innerHeight * 0.01;
            document.documentElement.style.setProperty('--vh', `${vh}px`);
            this.container.style.height = 'calc(var(--vh) * 100)';
        }

        // Apply safe area + iOS toolbar padding to controls overlay
        if (this.controlsOverlay) {
            this.controlsOverlay.style.paddingBottom = 'calc(env(safe-area-inset-bottom, 0px) + var(--ios-ui-bottom, 0px) + 12px)';
        }

        const btnPlay = document.getElementById('btn-play');
        const btnMute = document.getElementById('btn-mute');
        const btnFullscreen = document.getElementById('btn-fullscreen');
        const volumeSlider = document.getElementById('player-volume');
        const channelNameEl = document.getElementById('player-channel-name');

        if (!this.controlsOverlay) return;

        // Disable native controls
        this.video.controls = false;

        // Initial State: Hide all overlay elements until content is loaded
        this.loadingSpinner?.classList.remove('show');
        this.controlsOverlay?.classList.add('hidden');

        // Play/Pause toggle
        const togglePlay = () => {
            if (this.video.paused) {
                this.video.play();
            } else {
                this.video.pause();
            }
        };

        btnPlay?.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });

        // Center play button (large button shown when paused)
        const centerPlayBtn = document.getElementById('player-center-play');
        centerPlayBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });

        // Click on video to toggle play/pause
        this.video?.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });

        // Update play/pause UI
        const updatePlayUI = () => {
            const isPaused = this.video.paused;
            const hasVideo = this.video.src && this.video.src !== '' && this.video.readyState > 0;

            // Bottom bar button
            const iconPlay = btnPlay?.querySelector('.icon-play');
            const iconPause = btnPlay?.querySelector('.icon-pause');

            if (iconPlay && iconPause) {
                iconPlay.classList.toggle('hidden', !isPaused);
                iconPause.classList.toggle('hidden', isPaused);
            }

            // Center play button - show only when paused AND video is loaded
            if (centerPlayBtn) {
                centerPlayBtn.classList.toggle('show', isPaused && hasVideo);
            }
        };

        this.video.addEventListener('play', updatePlayUI);
        this.video.addEventListener('pause', updatePlayUI);

        // Keep the LIVE indicator honest without polling: timeupdate fires
        // about four times a second during playback and not at all otherwise.
        this.video.addEventListener('timeupdate', () => this.updateLiveButton());
        this.video.addEventListener('play', () => this.updateLiveButton());

        // Loading spinner
        this.video.addEventListener('waiting', () => {
            this.loadingSpinner?.classList.add('show');
        });

        this.video.addEventListener('canplay', () => {
            this.loadingSpinner?.classList.remove('show');
        });

        // A <video> that cannot decode what it is given drops its connection and
        // says nothing: the stream just stops. Record why (see handleMediaError).
        this.video.addEventListener('error', () => this.handleMediaError());

        // A stream that never starts raises no error at all - the element just
        // waits - so that kind of failure used to leave no trace anywhere. Note it
        // when nothing has played some seconds after loading began.
        this.video.addEventListener('loadstart', () => this.armStartWatch());
        this.video.addEventListener('playing', () => { this.clearStartWatch(); this.notePlaying(); });
        this.video.addEventListener('playing', () => this.publishPlaying()); // Codex r4: Watching, when it plays
        this.video.addEventListener('playing', () => this.notePictureShown());
        // #321: a live stream never ends. An end (the session's playlist closed) is a failure, recovered as one.
        this.video.addEventListener('ended', () => this.handleStreamFailure('The stream ended', 'Ended'));

        // Measurement for comparing delivery paths (see reportPlayEnd): a stall is
        // the element running out of data after it had started, not a seek.
        this.video.addEventListener('waiting', () => {
            if (this._playingAt != null && !this.video.seeking) this._stalls = (this._stalls || 0) + 1;
        });

        // Mute/Volume
        const updateVolumeUI = () => {
            const isMuted = this.video.muted || this.video.volume === 0;
            const iconVol = btnMute?.querySelector('.icon-vol');
            const iconMuted = btnMute?.querySelector('.icon-muted');

            if (iconVol && iconMuted) {
                iconVol.classList.toggle('hidden', isMuted);
                iconMuted.classList.toggle('hidden', !isMuted);
            }

            if (volumeSlider) {
                volumeSlider.value = this.video.muted ? 0 : Math.round(this.video.volume * 100);
            }
        };

        btnMute?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.video.muted) {
                this.video.muted = false;
                this.video.volume = (parseInt(volumeSlider?.value || 80) / 100) || 0.8;
            } else {
                this.video.muted = true;
            }
            updateVolumeUI();
        });

        volumeSlider?.addEventListener('input', (e) => {
            e.stopPropagation();
            const val = parseInt(e.target.value);
            this.video.volume = val / 100;
            this.video.muted = val === 0;
            updateVolumeUI();
        });

        this.video.addEventListener('volumechange', updateVolumeUI);

        // Captions
        this.captionsBtn = document.getElementById('player-captions-btn');
        this.captionsMenu = document.getElementById('player-captions-menu');
        this.captionsList = document.getElementById('player-captions-list');
        this.captionsMenuOpen = false;

        this.captionsBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleCaptionsMenu();
        });

        // Close captions menu when clicking outside
        document.addEventListener('click', (e) => {
            if (this.captionsMenuOpen &&
                !this.captionsMenu.contains(e.target) &&
                !this.captionsBtn.contains(e.target)) {
                this.closeCaptionsMenu();
            }
        });

        // Fullscreen
        btnFullscreen?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleFullscreen();
        });

        // Picture-in-Picture
        const btnStop = document.getElementById('btn-stop');
        btnStop?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.userStop();
        });

        const btnGoLive = document.getElementById('btn-go-live');
        btnGoLive?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.goToLive();
        });

        const btnPip = document.getElementById('btn-pip');
        btnPip?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.togglePictureInPicture();
        });

        // Overflow Menu
        const btnOverflow = document.getElementById('btn-overflow');
        const overflowMenu = document.getElementById('player-overflow-menu');

        btnOverflow?.addEventListener('click', (e) => {
            e.stopPropagation();
            overflowMenu?.classList.toggle('hidden');
        });

        // Copy Stream URL
        const btnCopyUrl = document.getElementById('btn-copy-url');
        btnCopyUrl?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.copyStreamUrl();
            overflowMenu?.classList.add('hidden');
        });

        // Close overflow menu when clicking outside
        document.addEventListener('click', (e) => {
            if (overflowMenu && !overflowMenu.classList.contains('hidden') &&
                !overflowMenu.contains(e.target) && e.target !== btnOverflow) {
                overflowMenu.classList.add('hidden');
            }
        });

        this.initPlayerActions();

        this.container.addEventListener('dblclick', () => this.toggleFullscreen());

        // Overlay Auto-hide Logic
        let overlayTimeout;
        const sidebarExpandBtn = document.getElementById('sidebar-expand-btn');

        const showOverlay = () => {
            // Idle player (#320): the "Select a channel" / Resume overlay is showing. The controls overlay would sit on
            // top of its Resume button and take the click, and there is nothing for the controls to control.
            if (this.overlay && !this.overlay.classList.contains('hidden')) return;
            // #321: the favourite can have changed from the channel list's star meanwhile; read it as the controls appear.
            if (this.controlsOverlay.classList.contains('hidden')) this.updatePlayerActions();
            this.controlsOverlay.classList.remove('hidden');
            this.container.style.cursor = 'default';
            sidebarExpandBtn?.classList.add('visible');
            resetOverlayTimer();
        };

        const hideOverlay = () => {
            if (!this.video.paused) {
                this.controlsOverlay.classList.add('hidden');
                this.container.style.cursor = 'none';
                sidebarExpandBtn?.classList.remove('visible');
            }
        };

        const resetOverlayTimer = () => {
            clearTimeout(overlayTimeout);
            if (!this.video.paused) {
                overlayTimeout = setTimeout(hideOverlay, 3000);
            }
        };

        this.container.addEventListener('mousemove', showOverlay);
        this.container.addEventListener('click', (e) => {
            showOverlay();
            // Only toggle play if clicking directly on video or container (not controls)
            if (e.target === this.video || e.target === this.container || e.target.classList.contains('watch-overlay')) {
                togglePlay();
            }
        });
        this.container.addEventListener('touchstart', showOverlay);

        this.video.addEventListener('play', resetOverlayTimer);
        this.video.addEventListener('pause', showOverlay);

        // Update Title when channel changes
        window.addEventListener('channelChanged', (e) => {
            if (channelNameEl && e.detail) {
                channelNameEl.textContent = e.detail.name || e.detail.tvgName || 'Live TV';
            }
            this.updatePlayerActions();
            showOverlay();
        });

        // Initial state
        updatePlayUI();
        updateVolumeUI();
    }

    /**
     * Toggle fullscreen mode (cross-browser including Safari)
     */
    toggleFullscreen() {
        const isFullscreen = document.fullscreenElement || document.webkitFullscreenElement;

        if (isFullscreen) {
            if (document.exitFullscreen) {
                document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            }
        } else {
            const element = this.container;
            if (element.requestFullscreen) {
                element.requestFullscreen().catch(err => console.error('Fullscreen error:', err));
            } else if (element.webkitRequestFullscreen) {
                element.webkitRequestFullscreen();
            } else if (this.video.webkitEnterFullscreen) {
                // iOS Safari: use native video fullscreen
                this.video.webkitEnterFullscreen();
            }
        }
    }

    /**
     * Toggle Picture-in-Picture mode (cross-browser including Safari)
     */
    async togglePictureInPicture() {
        try {
            // Standard PiP API (Chrome, Edge, Firefox)
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else if (document.pictureInPictureEnabled && this.video.readyState >= 2) {
                await this.video.requestPictureInPicture();
            }
            // Safari fallback using webkitPresentationMode
            else if (typeof this.video.webkitSetPresentationMode === 'function') {
                const mode = this.video.webkitPresentationMode;
                this.video.webkitSetPresentationMode(mode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
            }
        } catch (err) {
            if (err.name !== 'NotAllowedError') {
                console.error('Picture-in-Picture error:', err);
            }
        }
    }

    /**
     * Copy current stream URL to clipboard
     */
    copyStreamUrl() {
        if (!this.currentUrl) {
            console.warn('[Player] No stream URL to copy');
            return;
        }

        let streamUrl = this.currentUrl;

        // If it's a relative URL, make it absolute
        if (streamUrl.startsWith('/')) {
            streamUrl = window.location.origin + streamUrl;
        }

        const showPromptFallback = () => {
            prompt('Copy this URL:', streamUrl);
        };

        // navigator.clipboard is only available in secure contexts (HTTPS/localhost)
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(streamUrl).then(() => {
                // Show brief feedback
                const btn = document.getElementById('btn-copy-url');
                if (btn) {
                    const originalText = btn.textContent;
                    btn.textContent = 'Copied';
                    setTimeout(() => {
                        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg> Copy stream URL`;
                    }, 1500);
                }
                console.log('[Player] Stream URL copied:', streamUrl);
            }).catch(() => {
                showPromptFallback();
            });
        } else {
            // Fallback for insecure contexts (HTTP)
            showPromptFallback();
        }
    }


    /**
     * Toggle captions menu visibility
     */
    toggleCaptionsMenu() {
        if (!this.captionsMenu) return;

        this.captionsMenuOpen = !this.captionsMenuOpen;

        if (this.captionsMenuOpen) {
            this.updateCaptionsTracks();
            this.captionsMenu.classList.remove('hidden');
        } else {
            this.captionsMenu.classList.add('hidden');
        }
    }

    /**
     * Close captions menu
     */
    closeCaptionsMenu() {
        if (!this.captionsMenu) return;
        this.captionsMenuOpen = false;
        this.captionsMenu.classList.add('hidden');
    }

    /**
     * Update available caption tracks in the menu
     */
    updateCaptionsTracks() {
        if (!this.captionsList) return;

        // Clear existing list (keep only Off option)
        this.captionsList.innerHTML = '<button class="captions-option" data-index="-1" aria-pressed="false">Off</button>';

        // Add tracks
        if (this.video.textTracks && this.video.textTracks.length > 0) {
            let hasActiveTrack = false;

            for (let i = 0; i < this.video.textTracks.length; i++) {
                const track = this.video.textTracks[i];
                const btn = document.createElement('button');
                btn.className = 'captions-option';
                btn.setAttribute('aria-pressed', 'false');
                btn.textContent = track.label || `Track ${i + 1} (${track.language || 'unknown'})`;
                btn.dataset.index = i;

                if (track.mode === 'showing') {
                    btn.classList.add('active');
                    btn.setAttribute('aria-pressed', 'true');
                    hasActiveTrack = true;
                }

                btn.onclick = (e) => {
                    e.stopPropagation();
                    this.selectCaptionTrack(i);
                };

                this.captionsList.appendChild(btn);
            }

            // Handle "Off" button state
            const offBtn = this.captionsList.querySelector('[data-index="-1"]');
            if (offBtn) {
                if (!hasActiveTrack) {
                    offBtn.classList.add('active');
                    offBtn.setAttribute('aria-pressed', 'true');
                }
                offBtn.onclick = (e) => {
                    e.stopPropagation();
                    this.selectCaptionTrack(-1);
                };
            }
        }
    }

    /**
     * Select a caption track
     */
    selectCaptionTrack(index) {
        if (!this.video.textTracks) return;

        // Turn off all tracks
        for (let i = 0; i < this.video.textTracks.length; i++) {
            this.video.textTracks[i].mode = 'hidden'; // or 'disabled'
        }

        // Turn on selected track
        if (index >= 0 && index < this.video.textTracks.length) {
            this.video.textTracks[index].mode = 'showing';
        }

        this.closeCaptionsMenu();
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
    }

    /**
     * Hide the now playing overlay
     */
    hideNowPlayingOverlay() {
        if (this.overlayTimer) {
            clearTimeout(this.overlayTimer);
        }
        this.nowPlaying.classList.add('hidden');
    }

    /**
     * What this browser can actually decode, asked directly rather than
     * assumed. Chrome on Windows plays HEVC when the platform has a decoder,
     * Safari always does, and treating it as unsupported means re-encoding
     * streams that would have played untouched.
     */
    getCodecCapabilities() {
        if (this._codecCaps) return this._codecCaps;

        const MS = window.MediaSource;
        const supported = (type) => {
            try {
                if (MS && typeof MS.isTypeSupported === 'function' && MS.isTypeSupported(type)) return true;
            } catch (e) { /* fall through */ }
            try {
                return this.video.canPlayType(type) === 'probably';
            } catch (e) {
                return false;
            }
        };

        this._codecCaps = {
            hevc: supported('video/mp4; codecs="hvc1.1.6.L93.B0"')
                || supported('video/mp4; codecs="hev1.1.6.L93.B0"'),
            av1: supported('video/mp4; codecs="av01.0.05M.08"'),
            ac3: supported('audio/mp4; codecs="ac-3"'),
            eac3: supported('audio/mp4; codecs="ec-3"'),
            flac: supported('audio/mp4; codecs="flac"')
        };
        console.log('[Player] Codec support:', this._codecCaps);
        return this._codecCaps;
    }

    /**
     * Ask the server how to play something.
     *
     * The strategy used to be decided here: probe, apply heuristics, request a
     * session type. That logic now lives on the server so every client shares
     * one implementation. This sends what the browser can decode and plays
     * whatever comes back.
     *
     * Always asks for HLS segments (segmentedDelivery), exactly as the Apple
     * client does: there is one delivery path for every device. Returns null when
     * the server could not start the channel; play() then asks once more.
     */
    async resolvePlayback(channel, streamUrl, { force = false, audioEncode = false, generation = this._playGeneration, signal = null } = {}) {
        // PB5 (0235): this resolve belongs to one play() (its generation). A stop() or a newer
        // play() moves the generation on: the answer is then nobody's - no prompt, no forced
        // retry, and a session the server started for it is given straight back.
        const stale = () => generation !== this._playGeneration;
        const caps = this.getCodecCapabilities();
        const body = {
            force,
            // Ask for the audio to be re-encoded rather than copied: for a channel
            // whose audio frames this browser's decoder has already failed on.
            audioEncode: audioEncode || this.needsAudioEncode(channel),
            capabilities: {
                ...caps,
                hls: !!(window.Hls && window.Hls.isSupported()) || this.video.canPlayType('application/vnd.apple.mpegurl') !== '',
                fmp4: true,
                segmentedDelivery: true
            }
        };

        // A play names the channel; the server finds its address.
        if (channel && channel.sourceId !== undefined && channel.id !== undefined) {
            body.sourceId = channel.sourceId;
            body.channelId = channel.id;
            // Codex r8: the identity too, so the server plays the channel that has it now (its own lineup, never a
            // position the browser holds from before a reorder) or says it is gone
            if (channel.stableId) body.stableId = channel.stableId;
        }

        try {
            const res = await API.authFetch('/api/playback/resolve', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                ...(signal ? { signal } : {})
            });
            if (stale()) {
                if (res.ok) {
                    const late = await res.json().catch(() => null);
                    if (late && late.sessionId) this.releaseSession(late.sessionId);
                }
                return VideoPlayer.SUPERSEDED;
            }
            if (res.status === 409) {
                // Something else is using the provider's only stream: a
                // recording, or another device that is really watching. Ask
                // before taking it: the user is the only one who knows which
                // they would rather have.
                const conflict = (await res.json()).conflict;
                const otherViewer = conflict.type === 'viewer-in-progress';
                const proceed = await this.askInPlayer({
                    message: `${conflict.message}\n\n${otherViewer ? 'Stop the other stream and watch here?' : 'Stop the recording and watch now?'}`,
                    confirmLabel: otherViewer ? 'Stop it and watch here' : 'Stop recording and watch',
                    label: otherViewer ? 'Another device is watching' : 'A recording needs this stream'
                });
                // Stopped, or another channel picked, while the question was up: the answer
                // is about a play that no longer exists, so nothing is taken over.
                if (stale()) return VideoPlayer.SUPERSEDED;
                if (!proceed) {
                    this.updateTranscodeStatus('idle', otherViewer ? 'Another device is watching' : 'Recording in progress');
                    // Not null: null means "the server could not start it", which play()
                    // answers by asking again - and answering "no" to the prompt and then
                    // taking the other viewer's stream anyway is the one outcome the prompt
                    // exists to prevent.
                    return VideoPlayer.CANCELLED;
                }
                return this.resolvePlayback(channel, streamUrl, { force: true, audioEncode, generation, signal });
            }
            // 0180: the server stopped this start because a newer play from this viewer took
            // over. Not a failure: the newer play owns the screen, so this one says nothing.
            if (res.status === 499) return VideoPlayer.SUPERSEDED;
            // #60 (AUD-WEB-5): a sign-in that has run out goes to the sign-in page (as API.request does); any other
            // failure keeps the server's own sentence (C-B), and says whether asking again can help.
            if (res.status === 401) {
                localStorage.removeItem('authToken');
                window.location.href = '/login.html';
                return VideoPlayer.SIGNED_OUT;
            }
            if (!res.ok) {
                const answer = await res.json().catch(() => null);
                const message = answer && typeof answer.error === 'string' && answer.error.trim() ? answer.error.trim().slice(0, 300) : null;
                return { failed: true, status: res.status, message, retry: VideoPlayer.retryable(res.status) };
            }
            const decision = await res.json();
            if (stale()) {
                if (decision && decision.sessionId) this.releaseSession(decision.sessionId);
                return VideoPlayer.SUPERSEDED;
            }
            if (!decision || !decision.url) return null;
            console.log(`[Player] Server chose ${decision.strategy}: ${decision.reason}`);
            return decision;
        } catch (err) {
            if (stale() || (err && err.name === 'AbortError')) return VideoPlayer.SUPERSEDED;
            console.warn('[Player] Playback resolve failed:', err.message);
            return null;
        }
    }

    /** PB5: give back a session started for a play that was stopped or replaced meanwhile. */
    releaseSession(sessionId) {
        try {
            API.authFetch(`/api/transcode/${sessionId}`, { method: 'DELETE' });
        } catch (err) { /* best effort, as stopTranscodeSession */ }
    }

    /**
     * Watch for a recording that needs the provider stream.
     *
     * Polled only while something is playing, because that is the only time
     * the question can arise. Asks once per recording: if the answer is no,
     * the recording waits and starts the moment playback stops.
     */
    startConflictWatch() {
        if (this._conflictTimer) clearInterval(this._conflictTimer);
        this._conflictTimer = setInterval(() => this.checkConflict(), 20000);
        this.checkConflict();
    }

    stopConflictWatch() {
        if (this._conflictTimer) clearInterval(this._conflictTimer);
        this._conflictTimer = null;
    }

    async checkConflict() {
        // #239 (0485): nothing to ask while the player is paused or the tab is hidden
        if (this.video.paused || document.hidden || !this.currentUrl) return;
        try {
            const res = await API.authFetch('/api/playback/conflict');
            if (!res.ok) return;
            const prompt = await res.json();
            if (!prompt || this._promptedFor === prompt.scheduleId) return;

            this._promptedFor = prompt.scheduleId;
            const mins = Math.max(1, Math.round(prompt.startsInSec / 60));
            const generation = this._playGeneration;
            const stopNow = await this.askInPlayer({
                message: `${prompt.message}\n\nIt is due in about ${mins} minute${mins === 1 ? '' : 's'}.\n\n` +
                    `Stop watching so it can record?`,
                confirmLabel: 'Stop watching',
                label: 'A recording is about to start',
                kind: 'recording'
            });
            const abandoned = this._promptAbandoned === true;
            this._promptAbandoned = false;

            if (stopNow) {
                await this.stop();
            } else if (abandoned || generation !== this._playGeneration) {
                // The question went away because playback changed (another channel, or stopped) or the person left
                // Live TV, or because another question took its place, not because it was declined: ask again at a later
                // check (never the question that replaced it, which is on screen now).
                if (this._promptedFor === prompt.scheduleId) this._promptedFor = null;
            } else {
                await API.authFetch('/api/playback/conflict/decline', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ scheduleId: prompt.scheduleId })
                });
            }
        } catch (err) {
            // A coordination failure must never interrupt playback.
        }
    }

    /**
     * Play what the server told us to play.
     */
    async playDecision(decision, channel) {
        this.currentStrategy = decision.strategy || null;
        this.currentSessionId = decision.sessionId || null;
        this.currentStreamInfo = decision.info || null;
        this.updateQualityBadge();

        // What the measurement events (play-start / play-end) will say about this play.
        this._playMeta = {
            strategy: decision.strategy || 'unknown',
            container: decision.container || null,
            videoMode: decision.videoMode || null,
            hlsDelivery: true
        };
        this._resolveMs = this.elapsedSincePlayStart();

        const label = {
            direct: ['direct', 'Direct'],
            transcode: ['transcoding', `HLS (video ${decision.videoMode === 'copy' ? 'copied' : 'encoded'})`]
        }[decision.strategy] || ['direct', 'Direct'];
        this.updateTranscodeStatus(label[0], label[1]);

        if (decision.container === 'hls') {
            this.currentUrl = API.withStreamToken(decision.url);
            this.playHls(this.currentUrl);
        } else {
            this.currentUrl = API.withStreamToken(decision.url);
            this.video.src = this.currentUrl;
            this.video.play().catch(e => {
                if (e.name !== 'AbortError') console.log('[Player] Autoplay prevented:', e);
            });
        }

        this._playing = true;
        this._resumeChannel = null;
        // Codex r4: the list hears what plays from the media's own `playing` (publishPlaying), for this play only
        this._watchGeneration = this._playGeneration;
        this._programmeTitle = '';
        this.rememberChannel(channel);
        this.updateTabTitle();
        this.updateNowPlaying(channel);
        this.showNowPlayingOverlay();
        this.fetchEpgData(channel);
        this.startConflictWatch();
        this.startStallWatch();
        this.renderNowPlayingBar();
        window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
    }

    /**
     * Jump back to the live edge. On an HLS stream that means seeking to the
     * end of the seekable range.
     */
    goToLive() {
        if (this.hls && this.hls.liveSyncPosition != null) {
            this.video.currentTime = this.hls.liveSyncPosition;
            this.video.play().catch(() => { });
            this.updateLiveButton();
            return;
        }

        const seekable = this.video.seekable;
        if (seekable && seekable.length > 0) {
            const end = seekable.end(seekable.length - 1);
            if (isFinite(end) && end > 0) {
                this.video.currentTime = end;
                this.video.play().catch(() => { });
                this.updateLiveButton();
                return;
            }
        }

        // Nothing seekable yet: playback is already at the live edge.
        console.log('[Player] Stream is not seekable — already at the live edge');
    }

    /**
     * How far behind the live edge we are, in seconds. Null when unknown.
     */
    getLiveLatency() {
        // Codex 3 (sign-off): only an established live edge counts. hls.js reports latency 0 before it has a live
        // playlist (liveSyncPosition null, nothing seekable), which is not "at the edge": that is unknown.
        const seekable = this.video.seekable;
        const end = seekable && seekable.length > 0 ? seekable.end(seekable.length - 1) : NaN;
        const edge = Number.isFinite(end) && end > 0;
        if (this.hls) {
            const sync = this.hls.liveSyncPosition;
            if (!edge || typeof sync !== 'number' || !Number.isFinite(sync) || sync <= 0) return null;
            return typeof this.hls.latency === 'number' && Number.isFinite(this.hls.latency) ? this.hls.latency : null;
        }
        return edge ? Math.max(0, end - this.video.currentTime) : null;
    }

    /**
     * D-85 (S1): where playback is against the live edge: 'live' (within ~10s; HLS segments are 4s, so a tighter
     * threshold would flicker on every segment boundary), 'behind', or 'unknown' when the latency is not known yet.
     */
    static liveEdgeState(latency) {
        if (typeof latency !== 'number' || !Number.isFinite(latency)) return 'unknown';
        return latency < 10 ? 'live' : 'behind';
    }

    /** The Go to live button back to unknown (a stream switch), until the new stream shows its live edge. */
    /** Codex r5: the Go to live control, through the player's document (none in a bare harness: null). */
    liveButton() {
        const doc = this._document || (typeof document !== 'undefined' ? document : null);
        return doc && typeof doc.getElementById === 'function' ? doc.getElementById('btn-go-live') : null;
    }

    resetLiveEdge() {
        const btn = this.liveButton();
        if (!btn) return;
        btn.classList.remove('at-live');
        btn.setAttribute('data-live-state', 'unknown');
        btn.setAttribute('aria-label', 'Go to live');
        btn.title = 'Go to live';
    }

    /** The Go to live button: its words, its accessible name and its style all come from the one state. Unknown is
     *  neutral: the action ("Go to live", white, no dot), never a claim that it is live. */
    updateLiveButton() {
        const btn = this.liveButton();
        if (!btn) return;
        const latency = this.getLiveLatency();
        const state = VideoPlayer.liveEdgeState(latency);
        const name = state === 'live' ? 'Live' : 'Go to live';
        btn.classList.toggle('at-live', state === 'live');
        btn.setAttribute('data-live-state', state);
        btn.setAttribute('aria-label', name);
        btn.title = state === 'live' ? 'Live: at the live edge' : state === 'behind' ? `Go to live (${Math.round(latency)}s behind)` : name;
    }

    /**
     * Stop and cleanup current transcode session
     */
    async stopTranscodeSession({ keepalive = false } = {}) {
        if (this.currentSessionId) {
            console.log('[Player] Stopping transcode session:', this.currentSessionId);
            try {
                // Fire and forget cleanup
                API.authFetch(`/api/transcode/${this.currentSessionId}`, {
                    method: 'DELETE',
                    // The page is going (#320): keepalive lets the browser finish this request after it has gone.
                    ...(keepalive ? { keepalive: true } : {})
                });
            } catch (err) {
                console.error('Failed to stop session:', err);
            }
            this.currentSessionId = null;
        }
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
    }

    /** #321: uses one of the window's reconnects and says how long to wait before it (ms); null when none is left. */
    takeRecoverySlot() {
        const now = performance.now();
        this._recoveries = (this._recoveries || []).filter(t => now - t < VideoPlayer.RECOVERY_WINDOW_MS);
        if (this._recoveries.length >= VideoPlayer.RECOVERY_DELAYS_MS.length) return null;
        const delay = VideoPlayer.RECOVERY_DELAYS_MS[this._recoveries.length];
        this._recoveries.push(now);
        return delay;
    }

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
    }

    /** A reconnect of the current play is waiting on its takeover question (an older play's never counts). */
    reconnectPending() {
        return this._reconnectPendingGen != null && this._reconnectPendingGen === this._playGeneration;
    }

    /** GET /api/playback/:id/terminal-status (0094): true only for `taken-over`; anything else (or no answer in 5 s) recovers. */
    async sessionWasTakenOver(sessionId) {
        try {
            const ask = API.authFetch(`/api/playback/${encodeURIComponent(sessionId)}/terminal-status`)
                .then(res => (res && res.ok ? res.json() : null)).catch(() => null);
            const answer = await Promise.race([ask, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
            return !!answer && answer.status === 'taken-over';
        } catch (err) { return false; }
    }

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
    }

    /** The play is over and could not be recovered: the stream is given back and the error stays, with Try again. */
    showFailure(message) {
        if (this._playing || this.currentSessionId) this.stop();
        this.hideReconnecting();
        this.loadingSpinner?.classList.remove('show');
        this.showError(message, { retry: true });
    }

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
    }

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
    }

    stopStallWatch() {
        if (this._stallTimer) clearTimeout(this._stallTimer);
        this._stallTimer = null;
    }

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
    }

    /** The element is showing pictures: the play has played, and a reconnect has worked. */
    notePictureShown() {
        if (!this._playing) return;
        this._hasPlayed = true;
        this._progressAt = performance.now();
        this.hideReconnecting();
    }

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
    }

    hideReconnecting() {
        const was = this._reconnecting;
        this._reconnecting = false;
        if (this._reconnectEl) this._reconnectEl.classList.add('hidden');
        if (was) this.renderNowPlayingBar();
    }

    // ---- #321: the Now playing bar, on every page but Live TV while a stream plays ----

    initNowPlayingBar() {
        const live = document.getElementById('now-playing-bar-live');
        const stop = document.getElementById('now-playing-bar-stop');
        live?.addEventListener('click', () => { if (window.app && typeof window.app.navigateTo === 'function') window.app.navigateTo('live'); });
        stop?.addEventListener('click', () => this.userStop());
        this.renderNowPlayingBar();
    }

    /** LivePage says whether the player is out of sight (another page shows): the bar shows while something plays. */
    setAway(away) {
        this._away = !!away;
        this.renderNowPlayingBar();
    }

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
    }

    // ---- #321: the player's actions (Apple CustomPlayer.swift: Favourite, Record, Audio, Go to live, Last channel) ----

    initPlayerActions() {
        const on = (id, fn) => {
            const button = document.getElementById(id);
            button?.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); fn(); });
            return button;
        };
        on('btn-favourite', () => this.toggleFavourite());
        on('btn-record', () => this.recordThis());
        on('btn-last-channel', () => this.lastChannel());
        on('btn-audio', () => this.toggleAudioMenu());
        // Safari plays HLS itself: its audio tracks are the element's.
        const native = this.video && this.video.audioTracks;
        if (native && typeof native.addEventListener === 'function') {
            for (const type of ['addtrack', 'removetrack', 'change']) native.addEventListener(type, () => this.updateAudioTracks());
        }
        document.addEventListener('click', (e) => {
            const wrapper = document.getElementById('player-audio-wrapper');
            if (this._audioMenuOpen && wrapper && !wrapper.contains(e.target)) this.closeAudioMenu();
        });
        this.updatePlayerActions();
    }

    /** Codex r6: the shared favourites (favouriteStore.js); the heart follows them. */
    favStore() {
        if (typeof FavouriteStore === 'undefined') return null;
        const store = FavouriteStore.shared();
        if (this._favStore !== store) {
            this._favStore = store;
            store.subscribe(() => this.updatePlayerActions());
        }
        return store;
    }

    /** The actions' state for the channel playing now: favourite or not, Last channel shown or not, the audio tracks. */
    updatePlayerActions() {
        const channel = this.currentChannel;
        const fav = document.getElementById('btn-favourite');
        if (fav) {
            const list = window.app && window.app.channelList;
            const store = this.favStore();
            const isFavourite = !!channel && (store && store.loaded ? store.has(channel)
                : !!(list && typeof list.isFavorite === 'function' && list.isFavorite(channel.sourceId, channel.id, channel)));
            const label = isFavourite ? 'Unfavourite' : 'Favourite';
            fav.setAttribute('aria-pressed', String(isFavourite));
            fav.setAttribute('aria-label', label);
            fav.title = label;
            fav.classList.toggle('active', isFavourite);
            fav.querySelector('.icon-fav-on')?.classList.toggle('hidden', !isFavourite);
            fav.querySelector('.icon-fav-off')?.classList.toggle('hidden', isFavourite);
        }
        const last = document.getElementById('btn-last-channel');
        if (last) {
            const previous = this.previousChannel();
            last.classList.toggle('hidden', !previous);
            const name = previous ? (previous.name || previous.tvgName || 'the last channel') : '';
            last.title = previous ? `Last channel: ${name} (L)` : 'Last channel (L)';
            last.setAttribute('aria-label', previous ? `Last channel: ${name}` : 'Last channel');
        }
        this.updateAudioTracks();
    }

    /** A short notice inside the player (seen in fullscreen too, as the Apple player's): what an action did. */
    playerNotice(message, { kind = 'info' } = {}) {
        const doc = this._document || document;
        if (!this.container || !doc || typeof doc.createElement !== 'function') return;
        if (!this._noticeEl) {
            const el = doc.createElement('div');
            el.className = 'player-notice';
            el.setAttribute('role', 'status');
            el.setAttribute('aria-live', 'polite');
            this._noticeEl = el;
        }
        const el = this._noticeEl;
        el.textContent = String(message);
        el.classList.toggle('player-notice-error', kind === 'error');
        el.classList.remove('hidden');
        if (!el.parentNode) this.container.appendChild(el);
        if (this._noticeTimer) clearTimeout(this._noticeTimer);
        this._noticeTimer = setTimeout(() => { this._noticeTimer = null; el.classList.add('hidden'); }, kind === 'error' ? 8000 : 4000);
    }

    /** Favourite / Unfavourite the channel playing, through the channel list (its star, the Favourites group and the guide follow). */
    async toggleFavourite() {
        const channel = this.currentChannel;
        const store = this.favStore();
        const list = window.app && window.app.channelList;
        if (!channel || (!store && !list) || this._favouriteBusy) return;
        // Codex r6: the playing channel by source + stableId; written with its current bare id, refused if it is gone.
        // (No store loaded: through the channel list.)
        const isOn = () => (store ? store.has(channel) : list.isFavorite(channel.sourceId, channel.id, channel));
        const was = isOn();
        this._favouriteBusy = true;
        try {
            if (store) await store.toggle(channel, { strict: true });
            else await list.toggleFavorite(channel.sourceId, channel.id, channel);
        } catch (err) { /* the store puts its own change back */ } finally { this._favouriteBusy = false; }
        const now = isOn();
        this.updatePlayerActions();
        if (now === was) this.playerNotice('Could not update favourites.', { kind: 'error' });
        else this.playerNotice(now ? 'Added to favourites' : 'Removed from favourites');
    }

    /** What is on the playing channel now: the guide's loaded window, else the channel row's own now. Null when unknown. */
    currentProgramme() {
        const channel = this.currentChannel;
        if (!channel) return null;
        const now = Date.now();
        const guide = window.app && window.app.epgGuide;
        const p = guide && typeof guide.getCurrentProgramFor === 'function' ? guide.getCurrentProgramFor(channel) : null;
        if (p && p.startMs <= now && p.stopMs > now) return { title: p.title, description: p.description || '', start: p.startMs, stop: p.stopMs, guideId: guide.guideIdFor ? guide.guideIdFor(channel) : null };
        const n = channel.now;
        if (n && n.title && n.startTime <= now && n.endTime > now) return { title: n.title, description: n.description || '', start: n.startTime, stop: n.endTime, guideId: channel.tvgId || null };
        return null;
    }

    /**
     * Record this programme: the programme on air now on the playing channel, through the schedule call the Guide uses,
     * with the household's default buffers (left out, so the server applies them). Scheduling the same programme twice
     * gives back the one already scheduled. A clash is said at once (#12).
     */
    async recordThis() {
        const channel = this.currentChannel;
        if (!channel || this._recordBusy) return;
        const programme = this.currentProgramme();
        if (!programme) { this.playerNotice('No programme information to record.'); return; }
        this._recordBusy = true;
        try {
            const made = await API.recordings.schedule({
                sourceId: Number(channel.sourceId),
                channelItemId: channel.id,
                ...(channel.stableId ? { stableId: channel.stableId } : {}),
                ...(programme.guideId ? { guideId: programme.guideId } : {}), // the listing the programme came from
                channelName: channel.name || channel.tvgName || '',
                channelLogo: channel.tvgLogo || '',
                title: programme.title,
                description: programme.description,
                programStart: programme.start,
                programEnd: programme.stop
            });
            const clashes = Array.isArray(made && made.conflictsWith) ? made.conflictsWith.length : 0;
            this.playerNotice(clashes
                ? `Recording scheduled: ${programme.title}. It clashes with ${clashes} other recording${clashes === 1 ? '' : 's'} (see Recordings): one will wait or be missed.`
                : `Recording scheduled: ${programme.title}`);
        } catch (err) {
            const words = typeof UI !== 'undefined' && UI.errorText ? UI.errorText(err, 'Could not schedule the recording.') : 'Could not schedule the recording.';
            this.playerNotice(words, { kind: 'error' });
        } finally {
            this._recordBusy = false;
        }
    }

    /** The channel selected before this one, when it is another channel. */
    previousChannel() {
        const previous = this._previousChannel;
        if (!previous || this.channelKey(previous) === this.channelKey(this.currentChannel)) return null;
        return previous;
    }

    /** Back to the previous channel (selected in the list, so the list and the player agree); the two then swap. */
    lastChannel() {
        const previous = this.previousChannel();
        if (!previous) return;
        const list = window.app && window.app.channelList;
        if (list && typeof list.selectChannel === 'function') list.selectChannel({ channelId: previous.id, sourceId: previous.sourceId });
        else this.play(previous, null);
    }

    /** The stream's audio tracks: hls.js's, else the element's own (Safari). [{label, selected, select()}] */
    audioTracks() {
        const hls = this.hls;
        if (hls && Array.isArray(hls.audioTracks)) {
            return hls.audioTracks.map((t, i) => ({
                label: t.name || t.lang || `Track ${i + 1}`,
                selected: hls.audioTrack === i,
                select: () => { hls.audioTrack = i; }
            }));
        }
        const native = this.video && this.video.audioTracks;
        if (native && typeof native.length === 'number') {
            const out = [];
            for (let i = 0; i < native.length; i++) {
                const t = native[i];
                out.push({
                    label: t.label || t.language || `Track ${i + 1}`,
                    selected: !!t.enabled,
                    select: () => { for (let j = 0; j < native.length; j++) native[j].enabled = j === i; }
                });
            }
            return out;
        }
        return [];
    }

    /** The Audio button only when there is a choice; its menu lists the tracks, the playing one marked. */
    updateAudioTracks() {
        const wrapper = document.getElementById('player-audio-wrapper');
        if (!wrapper) return;
        const tracks = this.audioTracks();
        wrapper.classList.toggle('hidden', tracks.length < 2);
        if (tracks.length < 2) this.closeAudioMenu();
        const list = document.getElementById('player-audio-list');
        if (!list) return;
        list.replaceChildren();
        tracks.forEach((track) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `captions-option${track.selected ? ' active' : ''}`;
            button.setAttribute('aria-pressed', String(track.selected));
            button.textContent = track.label;
            button.addEventListener('click', (e) => {
                if (e && e.stopPropagation) e.stopPropagation();
                track.select();
                this.closeAudioMenu();
                this.updateAudioTracks();
            });
            list.appendChild(button);
        });
    }

    toggleAudioMenu() {
        if (this._audioMenuOpen) { this.closeAudioMenu(); return; }
        this.updateAudioTracks();
        const menu = document.getElementById('player-audio-menu');
        if (!menu) return;
        this._audioMenuOpen = true;
        menu.classList.remove('hidden');
        document.getElementById('btn-audio')?.setAttribute('aria-expanded', 'true');
    }

    closeAudioMenu() {
        this._audioMenuOpen = false;
        document.getElementById('player-audio-menu')?.classList.add('hidden');
        document.getElementById('btn-audio')?.setAttribute('aria-expanded', 'false');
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
        this.updateTranscodeStatus('error', `Playback error (HLS ${details})`);
        this.reportClientEvent({
            ...this.describeMediaError(),
            event: 'media-error',
            code: null,
            codeName: `HLS_${String((data && data.type) || 'error').slice(0, 20)}`,
            message: `${details}${http}`
        });
    }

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
    }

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
        // hls.js recovers from many of these by itself, so leave the badge to it.
        if (!this.hls) this.updateTranscodeStatus('error', `Playback error (${details.codeName || 'unknown'})`);

        if (this._reportedMediaErrorFor !== video.currentSrc) {
            this._reportedMediaErrorFor = video.currentSrc;
            this.reportClientEvent({ event: 'media-error', ...details });
        }

        if (this.shouldRetryWithAudioEncode(details)) {
            this.retryWithAudioEncode();
        } else if (this._audioEncodeActive && this.isAudioDecodeError(details)) {
            // Re-encoding the audio did not help this channel, so do not keep
            // asking for it.
            this.rememberAudioEncode(this.currentChannel, false);
        }
    }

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
    }

    /** A decode failure the browser attributes to the audio track. */
    isAudioDecodeError(details) {
        return details.code === 3 && /audio/i.test(details.message || '');
    }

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
    }

    async retryWithAudioEncode() {
        const channel = this.currentChannel;
        const key = this.channelKey(channel);
        if (!key) return;
        this._audioRetryKey = key;
        this.rememberAudioEncode(channel, true);
        console.warn('[Player] Audio decode failed; replaying with the audio re-encoded');
        await this.play(channel, this.currentStreamUrl, { audioEncode: true, isRetry: true });
    }

    channelKey(channel) {
        return channel && channel.sourceId !== undefined && channel.id !== undefined
            ? `${channel.sourceId}:${channel.id}` : null;
    }

    /** Channels whose audio this browser could not decode as sent, remembered locally. */
    loadAudioEncodeChannels() {
        try {
            const list = JSON.parse(localStorage.getItem('pigtv_audio_encode') || '[]');
            return Array.isArray(list) ? list : [];
        } catch (e) {
            return [];
        }
    }

    needsAudioEncode(channel) {
        const key = this.channelKey(channel);
        if (!key) return false;
        const list = this.loadAudioEncodeChannels();
        // Before 0121 the web keyed channels by their composite id (m3u_<source>_<id>).
        const legacy = `${channel.sourceId}:${channel.sourceType === 'xtream' ? 'xtream' : 'm3u'}_${channel.sourceId}_${channel.id}`;
        return list.includes(key) || list.includes(legacy);
    }

    rememberAudioEncode(channel, on) {
        const key = this.channelKey(channel);
        if (!key) return;
        let list = this.loadAudioEncodeChannels().filter(k => k !== key);
        if (on) list = [...list, key].slice(-200);
        try { localStorage.setItem('pigtv_audio_encode', JSON.stringify(list)); } catch (e) { /* remembering is optional */ }
    }

    /** How long a load may go without anything playing before it is worth reporting. */
    get startTimeoutMs() { return 15000; }

    armStartWatch() {
        this.clearStartWatch();
        const src = this.video && this.video.currentSrc;
        if (!src) return;
        this._startWatch = setTimeout(() => this.reportStartTimeout(src), this.startTimeoutMs);
    }

    clearStartWatch() {
        if (this._startWatch) {
            clearTimeout(this._startWatch);
            this._startWatch = null;
        }
    }

    /**
     * Nothing has played since this source began loading. Report it - once - with
     * what the element knows, unless there is an innocent explanation: playback
     * was paused (autoplay refused, or the user), the source was cleared or
     * replaced, or it has in fact moved.
     */
    reportStartTimeout(src) {
        this._startWatch = null;
        const video = this.video;
        if (!video || video.currentSrc !== src || this.isSourceCleared(video)) return;
        if (video.paused || video.currentTime > 0) return;
        if (this._reportedStartTimeoutFor === src) return;
        this._reportedStartTimeoutFor = src;

        const details = { ...this.describeMediaError(video), waitedSec: Math.round(this.startTimeoutMs / 1000) };
        console.warn(`[Player] Nothing played within ${details.waitedSec}s (${details.strategy}, ${details.path})`, details);
        this.reportClientEvent({ event: 'start-timeout', ...details });
    }

    /**
     * Measurement, so the two delivery paths can be compared on evidence rather than
     * feel: how long a channel change takes to reach a picture (play-start), and how
     * a play went once it had (play-end). Both go to the server log; neither affects
     * playback. Clock is performance.now(), so it does not jump with the wall clock.
     */
    elapsedSincePlayStart() {
        return this._playT0 == null ? null : performance.now() - this._playT0;
    }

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

    beginPlayMeasurement() {
        this._playT0 = performance.now();
        this._playMeta = { strategy: 'local', container: null, videoMode: null, hlsDelivery: true };
        this._resolveMs = null;
        this._playingAt = null;
        this._stalls = 0;
    }

    /** The element started playing. The first time per play, report how long it took. */
    notePlaying() {
        if (this._playT0 == null || this._playingAt != null) return;
        this._playingAt = performance.now();
        this.reportClientEvent({
            event: 'play-start',
            ...this._playMeta,
            resolveMs: this._resolveMs,
            totalMs: this._playingAt - this._playT0
        });
    }

    /** A play that got going is being closed out: say how it went, unless it was only a glimpse. */
    reportPlayEnd() {
        if (this._playingAt == null) return;
        const watchedSec = Math.round((performance.now() - this._playingAt) / 1000);
        this._playingAt = null;
        if (watchedSec < 10) return;
        this.reportClientEvent({ event: 'play-end', ...this._playMeta, watchedSec, stalls: this._stalls || 0 });
    }

    /** Best-effort diagnostics to the server. Must never affect playback. */
    reportClientEvent(payload) {
        try {
            API.authFetch('/api/playback/client-event', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }).catch(() => { /* diagnostics only */ });
        } catch (e) { /* diagnostics only */ }
    }

    async updateTranscodeStatus(mode, text) {
        const el = document.getElementById('player-transcode-status');
        if (!el) return;

        el.className = 'transcode-status'; // Reset classes

        if (mode === 'hidden') {
            el.classList.add('hidden');
            return;
        }

        el.textContent = text || mode;
        el.classList.add(mode);

        // Ensure it's visible
        el.classList.remove('hidden');
    }

    /**
     * Get quality label from video height
     */
    getQualityLabel(height) {
        if (height >= 2160) return '4K';
        if (height >= 1440) return '1440p';
        if (height >= 1080) return '1080p';
        if (height >= 720) return '720p';
        if (height >= 480) return '480p';
        if (height > 0) return `${height}p`;
        return null;
    }

    /**
     * Update quality badge display
     */
    updateQualityBadge() {
        const badge = document.getElementById('player-quality-badge');
        if (!badge) return;

        // D-67: the D-65 badge, the channel's measured quality and frame rate ("4K 50") when the server measured it
        // (C-X `measured`), else the decoded picture's height as before.
        const text = VideoPlayer.measuredBadgeText(this.currentChannel?.measured)
            || (this.currentStreamInfo?.height > 0 ? this.getQualityLabel(this.currentStreamInfo.height) : null);
        badge.classList.toggle('top', !!text && this.currentChannel?.measured?.label === '4K');
        if (text) {
            badge.textContent = text;
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
        }
    }

    /** "4K 50", "1080 25", "SD": a channel's measured { label, fps } as the badge says it, or null. */
    static measuredBadgeText(measured) {
        if (!measured || typeof measured.label !== 'string' || !measured.label) return null;
        return Number.isFinite(measured.fps) ? `${measured.label} ${measured.fps}` : measured.label;
    }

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
    }

    // ---- #320: a question inside the player, in place of confirm() ----

    /**
     * Ask a yes/no question in a banner inside the player (so it works in fullscreen and does not block the page).
     * Resolves true for the action, false for Cancel, Escape, or when a newer play, a stop or another question takes
     * its place. On a page where the player is not showing there is nothing to put a banner in, so the browser's own
     * confirm() asks (the person must still be able to answer a recording that is about to start).
     */
    askInPlayer({ message, confirmLabel, cancelLabel = 'Cancel', label, kind = 'question' }) {
        this.abandonPrompt(); // nobody answered the one this replaces
        const app = window.app;
        if (!this.container || (app && app.currentPage && app.currentPage !== 'live')) {
            return Promise.resolve(confirm(message));
        }
        return new Promise((resolve) => {
            const banner = document.createElement('div');
            banner.className = 'player-prompt';
            banner.setAttribute('role', 'alertdialog');
            banner.setAttribute('aria-label', label || 'Question');
            const text = document.createElement('p');
            text.className = 'player-prompt-message';
            text.id = 'player-prompt-message';
            text.textContent = message;
            banner.setAttribute('aria-describedby', text.id);
            const actions = document.createElement('div');
            actions.className = 'player-prompt-actions';
            const primary = document.createElement('button');
            primary.type = 'button';
            primary.className = 'btn btn-primary';
            primary.textContent = confirmLabel;
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.className = 'btn btn-secondary';
            cancel.textContent = cancelLabel;
            actions.appendChild(primary);
            actions.appendChild(cancel);
            banner.appendChild(text);
            banner.appendChild(actions);

            const previousFocus = document.activeElement;
            const prompt = { resolve: null, banner, kind };
            prompt.resolve = (answer) => {
                if (this._prompt !== prompt) return;
                this._prompt = null;
                banner.remove();
                // Focus goes back to where it was, unless that is gone from the page.
                try { if (previousFocus && previousFocus !== document.body && previousFocus.isConnected !== false && previousFocus.focus) previousFocus.focus(); } catch (err) { /* nothing to restore */ }
                resolve(answer);
            };
            primary.addEventListener('click', () => prompt.resolve(true));
            cancel.addEventListener('click', () => prompt.resolve(false));
            banner.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); prompt.resolve(false); }
            });
            this._prompt = prompt;
            this.container.appendChild(banner);
            primary.focus();
        });
    }

    /**
     * The person left Live TV (the banner would be left behind in a hidden player), or another question replaces it. A clash question is simply
     * cancelled. The recording-due question is cancelled without counting as a decline, and asked again at the next
     * check (which uses confirm() while the player is hidden): a recording must never be silently declined.
     */
    abandonPrompt() {
        if (!this._prompt) return;
        if (this._prompt.kind === 'recording') this._promptAbandoned = true;
        this._prompt.resolve(false);
    }

    /** A pending question is answered "no" when a newer play or a stop takes its place. */
    cancelPrompt() {
        if (this._prompt) this._prompt.resolve(false);
    }

    // ---- #320: remember the last channel, the tab title, Media Session ----

    /** Where this browser keeps the last channel: per signed-in user, so two people on one browser do not share it. */
    lastChannelKey() {
        const user = window.app && window.app.currentUser;
        const who = user && (user.id ?? user.username);
        return who === undefined || who === null ? null : `pigtv_last_channel:${who}`;
    }

    rememberChannel(channel) {
        const key = this.lastChannelKey();
        if (!key || !channel) return;
        try {
            localStorage.setItem(key, JSON.stringify({ sourceId: channel.sourceId, id: channel.id }));
        } catch (err) { /* storage may be blocked: the channel is simply not remembered */ }
    }

    recallChannel() {
        const key = this.lastChannelKey();
        if (!key) return null;
        try {
            const saved = JSON.parse(localStorage.getItem(key));
            return saved && saved.id !== undefined && saved.sourceId !== undefined ? saved : null;
        } catch (err) { return null; }
    }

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
    }

    /** The remembered channel, if it is still in the line-up. */
    savedChannel() {
        const saved = this.recallChannel();
        const list = window.app && window.app.channelList;
        return (saved && list && list.findChannel(saved.sourceId, saved.id)) || null;
    }

    offerResumeFor(channel) {
        this._resumeChannel = channel;
        this.renderIdleOverlay();
    }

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
    }

    resume() {
        const channel = this._resumeChannel;
        this._resumeChannel = null;
        if (!channel) return;
        const list = window.app && window.app.channelList;
        if (list) list.selectChannel({ channelId: channel.id, sourceId: channel.sourceId });
        else this.play(channel, null);
    }

    /** The tab says what is playing ("Seven News · PigTV") while Live TV shows; every other page names itself. */
    updateTabTitle() {
        const app = window.app;
        if (this._playing && this.currentChannel && (!app || app.currentPage === 'live')) {
            document.title = `${this.currentChannel.name || this.currentChannel.tvgName || 'Live TV'} \u00b7 PigTV`;
        } else if (app && typeof app.titleFor === 'function') {
            const page = app.pages && app.pages[app.currentPage];
            document.title = app.titleFor(app.currentPage, page && page.currentPath ? page.currentPath() : undefined);
        }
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
    }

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

    /**
     * Show error overlay
     */
    showError(message, { retry = false } = {}) {
        // Codex r3: a terminal failure: no game is requested or watched. Codex r5: kept for Try again.
        this._retryGame = window.app?.channelList?.playEnded?.() || null;
        // #321: on another page the player (and its error) is out of sight: the notice says it there.
        if (this._away && typeof UI !== 'undefined' && UI.toast) UI.toast(String(message ?? ''), { kind: 'error' });
        this.overlay.classList.remove('hidden');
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

    /**
     * Handle keyboard shortcuts
     */
    handleKeyboard(e) {
        // #320: the keys belong to Live TV. On the Guide, Recordings, Settings or Sport the player is hidden, and
        // its volume and play state are not changed from there.
        if (window.app && window.app.currentPage !== 'live') return;
        if (document.activeElement.tagName === 'INPUT') return;
        // Space on a focused control is that control's (F4), not play/pause.
        if (e.key === ' ' && e.target?.closest?.('button, [data-key-activate], select, textarea')) return;

        switch (e.key) {
            case ' ':
            case 'k':
                e.preventDefault();
                this.video.paused ? this.video.play() : this.video.pause();
                break;
            case 'f':
                e.preventDefault();
                this.toggleFullscreen();
                break;
            case 'm':
                e.preventDefault();
                this.video.muted = !this.video.muted;
                break;
            case 'ArrowUp':
                if (!this.settings.arrowKeysChangeChannel) {
                    e.preventDefault();
                    this.video.volume = Math.min(1, this.video.volume + 0.1);
                }
                // If arrowKeysChangeChannel is true, let HomePage handle it
                break;
            case 'ArrowDown':
                if (!this.settings.arrowKeysChangeChannel) {
                    e.preventDefault();
                    this.video.volume = Math.max(0, this.video.volume - 0.1);
                }
                // If arrowKeysChangeChannel is true, let HomePage handle it
                break;
            case 'ArrowLeft':
                e.preventDefault();
                // Volume down when arrow keys are for channels
                if (this.settings.arrowKeysChangeChannel) {
                    this.video.volume = Math.max(0, this.video.volume - 0.1);
                }
                break;
            case 'ArrowRight':
                e.preventDefault();
                // Volume up when arrow keys are for channels
                if (this.settings.arrowKeysChangeChannel) {
                    this.video.volume = Math.min(1, this.video.volume + 0.1);
                }
                break;
            case 'PageUp':
            case 'ChannelUp':
                e.preventDefault();
                this.channelUp();
                break;
            case 'PageDown':
            case 'ChannelDown':
                e.preventDefault();
                this.channelDown();
                break;
            case 'l':
            case 'Backspace':
                // #321: Last channel (only on Live TV, as every key here); Ctrl/Cmd/Alt+L stay the browser's (address bar)
                if (e.ctrlKey || e.metaKey || e.altKey || !this.previousChannel()) break;
                e.preventDefault();
                this.lastChannel();
                break;
            case 'i':
                // Show/hide info overlay
                e.preventDefault();
                if (this.nowPlaying.classList.contains('hidden')) {
                    this.showNowPlayingOverlay();
                } else {
                    this.hideNowPlayingOverlay();
                }
                break;
        }
    }

    /**
     * Go to previous channel
     */
    channelUp() {
        if (!window.app?.channelList) return;
        // #334: a game played from Sport steps through the live games, as the sidebar lists them (Codex r4: only while
        // the games are the view shown, as the arrow keys)
        if (window.app.channelList.gamesShown?.()) { window.app.channelList.stepGame(-1); return; }
        const channels = window.app.channelList.getVisibleChannels();
        if (channels.length === 0) return;

        const currentIdx = this.currentChannel
            ? channels.findIndex(c => c.id === this.currentChannel.id && String(c.sourceId) === String(this.currentChannel.sourceId))
            : -1;

        const prevIdx = currentIdx <= 0 ? channels.length - 1 : currentIdx - 1;
        window.app.channelList.selectChannel({ channelId: channels[prevIdx].id, sourceId: channels[prevIdx].sourceId });
    }

    /**
     * Go to next channel
     */
    channelDown() {
        if (!window.app?.channelList) return;
        if (window.app.channelList.gamesShown?.()) { window.app.channelList.stepGame(1); return; }
        const channels = window.app.channelList.getVisibleChannels();
        if (channels.length === 0) return;

        const currentIdx = this.currentChannel
            ? channels.findIndex(c => c.id === this.currentChannel.id && String(c.sourceId) === String(this.currentChannel.sourceId))
            : -1;

        const nextIdx = currentIdx >= channels.length - 1 ? 0 : currentIdx + 1;
        window.app.channelList.selectChannel({ channelId: channels[nextIdx].id, sourceId: channels[nextIdx].sourceId });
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
