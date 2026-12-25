/**
 * What the server is asked: how to play, the clash with another viewer, ending a session.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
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
    },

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
    },

    /** PB5: give back a session started for a play that was stopped or replaced meanwhile. */
    releaseSession(sessionId) {
        API.authFetch(`/api/transcode/${sessionId}`, { method: 'DELETE' })
            .catch(() => { /* best effort, as stopTranscodeSession */ });
    },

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
    },

    stopConflictWatch() {
        if (this._conflictTimer) clearInterval(this._conflictTimer);
        this._conflictTimer = null;
    },

    async checkConflict() {
        // #239 (0485): nothing to ask while the player is paused or the tab is hidden
        if (this.video.paused || document.hidden || !this.currentUrl) return;
        // #508: the play this check is for. An answer that comes after a change of channel is not this play's.
        const asked = this._playGeneration;
        let unsent = null; // the question an answer is owed for
        try {
            const res = await API.authFetch('/api/playback/conflict');
            if (!res.ok) return;
            const prompt = await res.json();
            if (asked !== this._playGeneration || !prompt || this._promptedFor === prompt.scheduleId) return;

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
                if (window.app?.currentPage === 'live') this.close(); // back to the page before, as Close does
                else this.userStop();
            } else if (abandoned || generation !== this._playGeneration) {
                // The question went away because playback changed (another channel, or stopped) or the person left
                // the player, or because another question took its place, not because it was declined: ask again at a later
                // check (never the question that replaced it, which is on screen now).
                if (this._promptedFor === prompt.scheduleId) this._promptedFor = null;
            } else {
                unsent = prompt.scheduleId;
                const sent = await API.authFetch('/api/playback/conflict/decline', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ scheduleId: prompt.scheduleId })
                });
                // 200 with success:false means nothing was recorded (no stream of this viewer's just then)
                if (sent.ok && (await sent.json()).success === true) unsent = null;
            }
        } catch (err) {
            // A coordination failure must never interrupt playback.
        }
        // #508: an answer that did not arrive: the question comes back at a later check
        if (unsent !== null && this._promptedFor === unsent) this._promptedFor = null;
    },

    /**
     * Play what the server told us to play.
     */
    async playDecision(decision, channel) {
        this.currentStrategy = decision.strategy || null;
        this.currentSessionId = decision.sessionId || null;
        this.currentStreamInfo = decision.info || null;

        // What the measurement events (play-start / play-end) will say about this play.
        this._playMeta = {
            strategy: decision.strategy || 'unknown',
            container: decision.container || null,
            videoMode: decision.videoMode || null,
            hlsDelivery: true
        };
        this._resolveMs = this.elapsedSincePlayStart();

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
        this.fetchEpgData(channel);
        this.startConflictWatch();
        this.startStallWatch();
        this.renderNowPlayingBar();
        window.dispatchEvent(new CustomEvent('channelChanged', { detail: channel }));
    },

    /**
     * Stop and cleanup current transcode session
     */
    async stopTranscodeSession({ keepalive = false } = {}) {
        if (this.currentSessionId) {
            console.log('[Player] Stopping transcode session:', this.currentSessionId);
            // Fire and forget cleanup
            API.authFetch(`/api/transcode/${this.currentSessionId}`, {
                method: 'DELETE',
                // The page is going (#320): keepalive lets the browser finish this request after it has gone.
                ...(keepalive ? { keepalive: true } : {})
            }).catch(err => console.error('Failed to stop session:', err));
            this.currentSessionId = null;
        }
    }
});
