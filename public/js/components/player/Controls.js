/**
 * The controls over the picture, full screen, picture in picture and the keys.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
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

        const btnPlay = document.getElementById('btn-play');
        const btnMute = document.getElementById('btn-mute');
        const btnFullscreen = document.getElementById('btn-fullscreen');
        const volumeSlider = document.getElementById('player-volume');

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

        // Update play/pause UI
        const updatePlayUI = () => {
            const isPaused = this.video.paused;

            const iconPlay = btnPlay?.querySelector('.icon-play');
            const iconPause = btnPlay?.querySelector('.icon-pause');

            if (iconPlay && iconPause) {
                iconPlay.classList.toggle('hidden', !isPaused);
                iconPause.classList.toggle('hidden', isPaused);
            }

            btnPlay?.setAttribute('aria-label', isPaused ? 'Play' : 'Pause');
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

        // Fullscreen
        btnFullscreen?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleFullscreen();
        });

        for (const id of ['btn-stop', 'player-overlay-close']) document.getElementById(id)?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.close();
        });

        const btnGoLive = document.getElementById('btn-go-live');
        btnGoLive?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.goToLive();
        });

        const btnPip = document.getElementById('btn-pip');
        btnPip?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.leavePlaying();
        });

        this.initPlayerActions();
        this.initCard();
        this.initFloating();

        // on the picture only: two quick presses on a button are two presses
        this.container.addEventListener('dblclick', (e) => { if (!e.target.closest('button, input, .pl-pill, .pl-card, .player-prompt')) this.toggleFullscreen(); });

        // Overlay Auto-hide Logic
        let overlayTimeout;

        const showOverlay = () => {
            // Idle player (#320): the loading, failure or Resume overlay is showing. The controls overlay would sit on
            // top of its Resume button and take the click, and there is nothing for the controls to control.
            if (this.overlay && !this.overlay.classList.contains('hidden')) return;
            // #321: the favourite can have changed from the channel list's star meanwhile; read it as the controls appear.
            if (this.controlsOverlay.classList.contains('hidden')) { this.updatePlayerActions(); this.drawCard(); }
            this.controlsOverlay.classList.remove('hidden');
            this.container.style.cursor = 'default';
            resetOverlayTimer();
        };

        const hideOverlay = () => {
            // Not under the keyboard: a control that fades loses the focus (Escape puts them away)
            if (this.video.paused || this._list || this.controlsOverlay.querySelector(':focus-visible')) return;
            this.controlsOverlay.classList.add('hidden');
            this.container.style.cursor = 'none';
        };

        const resetOverlayTimer = () => {
            clearTimeout(overlayTimeout);
            if (!this.video.paused) {
                overlayTimeout = setTimeout(hideOverlay, 3000);
            }
        };

        this.showControls = showOverlay;
        this.hideControls = hideOverlay;
        this.toggleControls = () => (this.controlsOverlay.classList.contains('hidden') ? showOverlay() : hideOverlay());
        this.container.addEventListener('mousemove', showOverlay);
        this.container.addEventListener('focusin', showOverlay); // the keyboard reached a control
        this.container.addEventListener('focusout', () => resetOverlayTimer());
        this.container.addEventListener('click', (e) => {
            const onPicture = e.target === this.video || e.target === this.container || e.target.classList.contains('watch-overlay') || e.target.classList.contains('pl-mid');
            // An open list closes, and that is all the click does
            if (this._list) { if (!e.target.closest?.('.pl-list')) this.closeList(); return; }
            // By touch the first tap shows the controls and the next hides them; a mouse has them already, and pauses
            // (as they were when the finger came down: the browser sends a mouse move of its own before the click)
            if (onPicture && this._touched) { if (this._tapShows) showOverlay(); else hideOverlay(); return; }
            showOverlay();
            if (onPicture) togglePlay();
        });
        this.container.addEventListener('pointerdown', (e) => {
            this._touched = e.pointerType === 'touch';
            this._tapShows = this.controlsOverlay.classList.contains('hidden');
        });

        this.video.addEventListener('play', resetOverlayTimer);
        this.video.addEventListener('pause', showOverlay);

        // The card says the new channel
        window.addEventListener('channelChanged', () => {
            this.updatePlayerActions();
            this.drawCard();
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

    /** How far behind the edge hls.js keeps an ordinary live picture (3 segments, about 12 s): that is live, not behind. */
    liveTarget() {
        const target = this.hls && this.hls.targetLatency;
        return typeof target === 'number' && Number.isFinite(target) && target > 0 ? target : 0;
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
        const state = VideoPlayer.liveEdgeState(latency, this.liveTarget());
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
        // #320: the keys belong to the player. On the Guide, Recordings, Settings or Sport the player is hidden, and
        // its volume and play state are not changed from there.
        if (window.app && window.app.currentPage !== 'live') return;
        if (document.activeElement.tagName === 'INPUT') return;
        if (e.key !== 'Escape' && e.key !== 'i') this.showControls?.(); // the way back to them without a mouse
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
                // If arrowKeysChangeChannel is true, LivePage handles it
                break;
            case 'ArrowDown':
                if (!this.settings.arrowKeysChangeChannel) {
                    e.preventDefault();
                    this.video.volume = Math.max(0, this.video.volume - 0.1);
                }
                // If arrowKeysChangeChannel is true, LivePage handles it
                break;
            case 'Escape':
                if (this._list) { this.closeList({ focus: true }); break; }
                if (this.controlsOverlay?.contains(document.activeElement)) document.activeElement.blur();
                this.hideControls?.();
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
                if (this._list || this._prompt) break; // it scrolls the list, or a question waits
                e.preventDefault();
                this.channelUp();
                break;
            case 'PageDown':
            case 'ChannelDown':
                if (this._list || this._prompt) break;
                e.preventDefault();
                this.channelDown();
                break;
            case 'l':
            case 'Backspace':
                // #321: Last channel (only on the player, as every key here); Ctrl/Cmd/Alt+L stay the browser's (address bar)
                if (e.ctrlKey || e.metaKey || e.altKey || !this.previousChannel()) break;
                e.preventDefault();
                this.lastChannel();
                break;
            case 'i':
                e.preventDefault();
                this.toggleControls();
                break;
        }
    },

    /** The channel before this one in the Channels list (the game before, for a game played from Sport). */
    channelUp() {
        window.app?.channelList?.step(-1);
    },

    /** The next one. */
    channelDown() {
        window.app?.channelList?.step(1);
    }
});

Object.assign(VideoPlayer, {
    /** Up to this many seconds behind where the stream normally plays is still live: more than a 4 s segment, less than one press of Back 10. */
    LIVE_WITHIN_S: 8,
    /**
     * D-85 (S1): where playback is against the live edge: 'live', 'behind', or 'unknown' when the latency is not known
     * yet. `target`: how far behind the edge the stream plays when it is live (liveTarget).
     */
    liveEdgeState(latency, target = 0) {
        if (typeof latency !== 'number' || !Number.isFinite(latency)) return 'unknown';
        return latency < target + VideoPlayer.LIVE_WITHIN_S ? 'live' : 'behind';
    }
});
