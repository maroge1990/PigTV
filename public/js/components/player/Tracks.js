/**
 * The subtitles and audio menus.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<VideoPlayer>} */
const VideoPlayerTracks = {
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
    },

    /**
     * Close captions menu
     */
    closeCaptionsMenu() {
        if (!this.captionsMenu) return;
        this.captionsMenuOpen = false;
        this.captionsMenu.classList.add('hidden');
    },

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
                btn.dataset.index = /** @type {any} */ (i);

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
    },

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
    },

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
    },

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
    },

    toggleAudioMenu() {
        if (this._audioMenuOpen) { this.closeAudioMenu(); return; }
        this.updateAudioTracks();
        const menu = document.getElementById('player-audio-menu');
        if (!menu) return;
        this._audioMenuOpen = true;
        menu.classList.remove('hidden');
        document.getElementById('btn-audio')?.setAttribute('aria-expanded', 'true');
    },

    closeAudioMenu() {
        this._audioMenuOpen = false;
        document.getElementById('player-audio-menu')?.classList.add('hidden');
        document.getElementById('btn-audio')?.setAttribute('aria-expanded', 'false');
    }
};
Object.assign(VideoPlayer.prototype, VideoPlayerTracks);
