/**
 * What a play tells the server: start-up time and how it ended.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
    armStartWatch() {
        this.clearStartWatch();
        const src = this.video && this.video.currentSrc;
        if (!src) return;
        this._startWatch = setTimeout(() => this.reportStartTimeout(src), this.startTimeoutMs);
    },

    clearStartWatch() {
        if (this._startWatch) {
            clearTimeout(this._startWatch);
            this._startWatch = null;
        }
    },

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
    },

    /**
     * Measurement, so the two delivery paths can be compared on evidence rather than
     * feel: how long a channel change takes to reach a picture (play-start), and how
     * a play went once it had (play-end). Both go to the server log; neither affects
     * playback. Clock is performance.now(), so it does not jump with the wall clock.
     */
    elapsedSincePlayStart() {
        return this._playT0 == null ? null : performance.now() - this._playT0;
    },

    beginPlayMeasurement() {
        this._playT0 = performance.now();
        this._playMeta = { strategy: 'local', container: null, videoMode: null, hlsDelivery: true };
        this._resolveMs = null;
        this._playingAt = null;
        this._stalls = 0;
    },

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
    },

    /** A play that got going is being closed out: say how it went, unless it was only a glimpse. */
    reportPlayEnd() {
        if (this._playingAt == null) return;
        const watchedSec = Math.round((performance.now() - this._playingAt) / 1000);
        this._playingAt = null;
        if (watchedSec < 10) return;
        this.reportClientEvent({ event: 'play-end', ...this._playMeta, watchedSec, stalls: this._stalls || 0 });
    },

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
});
