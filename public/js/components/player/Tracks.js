/**
 * What Audio & subtitles lists: the stream's audio tracks and its subtitles.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
    /**
     * Update available caption tracks in the menu
     */
    updateCaptionsTracks() {
        this.captionsList ||= document.getElementById('player-captions-list');
        if (!this.captionsList) return;

        // Clear existing list (keep only Off option)
        this.captionsList.innerHTML = '<button type="button" class="captions-option active" data-index="-1" aria-pressed="true">Off</button>';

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
                } else {
                    offBtn.classList.remove('active');
                    offBtn.setAttribute('aria-pressed', 'false');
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

        this.closeList();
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

    /** The audio tracks, only when there is a choice, the playing one marked. */
    updateAudioTracks() {
        const wrapper = document.getElementById('player-audio-wrapper');
        if (!wrapper) return;
        const tracks = this.audioTracks();
        wrapper.classList.toggle('hidden', tracks.length < 2);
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
                this.closeList();
                this.updateAudioTracks();
            });
            list.appendChild(button);
        });
    }
});
