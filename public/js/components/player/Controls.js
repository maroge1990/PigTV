/**
 * The controls over the picture, full screen, picture in picture and the keys.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<VideoPlayer>} */
const VideoPlayerControls = {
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
    },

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
    },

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
    },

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
    },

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
    },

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
    },

    /** The Go to live button back to unknown (a stream switch), until the new stream shows its live edge. */
    /** Codex r5: the Go to live control, through the player's document (none in a bare harness: null). */
    liveButton() {
        const doc = this._document || (typeof document !== 'undefined' ? document : null);
        return doc && typeof doc.getElementById === 'function' ? doc.getElementById('btn-go-live') : null;
    },

    resetLiveEdge() {
        const btn = this.liveButton();
        if (!btn) return;
        btn.classList.remove('at-live');
        btn.setAttribute('data-live-state', 'unknown');
        btn.setAttribute('aria-label', 'Go to live');
        btn.title = 'Go to live';
    },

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
    },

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
    },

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
    },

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
};
Object.assign(VideoPlayer.prototype, VideoPlayerControls);

/** @satisfies {ThisType<typeof VideoPlayer>} */
const VideoPlayerControlsStatics = {
    /**
     * D-85 (S1): where playback is against the live edge: 'live' (within ~10s; HLS segments are 4s, so a tighter
     * threshold would flicker on every segment boundary), 'behind', or 'unknown' when the latency is not known yet.
     */
    liveEdgeState(latency) {
        if (typeof latency !== 'number' || !Number.isFinite(latency)) return 'unknown';
        return latency < 10 ? 'live' : 'behind';
    }
};
Object.assign(VideoPlayer, VideoPlayerControlsStatics);
