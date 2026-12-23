/**
 * The controls over a recording: the live player's card (css/player.css) with a line that can be dragged, the preview
 * picture over it, Auto-skip and Audio & subtitles. Playing, breaks and Go to live are recordings/Player.js, which
 * makes one of these for each recording it opens.
 */
'use strict';

class RecordingControls {
    static SKIP_S = 10;
    static HIDE_MS = 3000;
    static AUTO_SKIP_KEY = 'pigtv_auto_skip'; // a choice for this browser, as the volume is
    static VOLUME_KEY = 'pigtv_last_volume'; // the live player's

    /** What the player draws. `row`: the recording as a list answers it; `look`: RecordingsPage.look(row). */
    static html(row, look) {
        const icon = (path) => `<svg viewBox="0 0 24 24" fill="currentColor" class="icon" aria-hidden="true"><path d="${path}"/></svg>`;
        const round = icon('M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z');
        return `
            <div class="recording-player-box video-container">
                <video playsinline></video>
                <div class="watch-overlay pl-controls">
                    <div class="pl-top">
                        <button type="button" class="pl-pill recording-player-close">Close</button>
                        <button type="button" class="pl-pill rp-float">Picture in picture</button>
                        <span class="pl-gap"></span>
                        <div class="pl-pill pl-volume">
                            <button type="button" class="rp-mute" aria-label="Mute" title="Mute (M)">Volume</button>
                            <input type="range" class="watch-volume rp-volume" min="0" max="100" value="80" aria-label="Volume">
                        </div>
                        <button type="button" class="pl-pill rp-full" title="Full screen (F)">Full screen</button>
                    </div>
                    <div class="pl-mid">
                        <button type="button" class="pl-round rp-back" aria-label="Back 10 seconds">${round}<span aria-hidden="true">10</span></button>
                        <button type="button" class="pl-round pl-round-lg rp-play" aria-label="Pause">${icon('M8 5v14l11-7z')}${icon('M6 19h4V5H6v14zm8-14v14h4V5h-4z')}</button>
                        <button type="button" class="pl-round pl-forward rp-forward" aria-label="Forward 10 seconds">${round}<span aria-hidden="true">10</span></button>
                    </div>
                    <div class="watch-loading"><div class="loading-spinner"></div></div>
                    <div class="pl-card">
                        <div class="pl-what">${this.whatHtml(row, look)}</div>
                        <div class="pl-cells">
                            <button type="button" class="pl-cell rp-auto" aria-pressed="false"><span class="pl-disc"><b></b></span><span class="pl-label">Auto-skip</span></button>
                            <button type="button" class="pl-cell rp-audio" aria-haspopup="true" aria-expanded="false"><span class="pl-disc">${icon('M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zM6 12h3v2H6v-2zm8 5H6v-2h8v2zm4 0h-2v-2h2v2zm0-3h-7v-2h7v2z')}</span><span class="pl-label">Audio & subtitles</span></button>
                        </div>
                        <p class="recording-sound-note" role="status" hidden></p>
                        <div class="pl-line">
                            <span class="pl-time rp-now pig-amount"></span>
                            <div class="rp-scrub" role="slider" tabindex="0" aria-label="Position" aria-valuemin="0">
                                <span class="pl-track"><i></i></span>
                                <div class="ad-markers" aria-hidden="true"></div>
                                <span class="rp-knob" aria-hidden="true"></span>
                                <div class="rp-preview" aria-hidden="true" hidden><span class="rp-picture" hidden></span><b class="pig-amount"></b></div>
                            </div>
                            <button type="button" class="pl-live skip-ad-btn" hidden>Skip break</button>
                            <div class="go-live-note" role="status" hidden><span class="visually-hidden go-live-note-text">Jumped to live</span><button type="button" class="pl-live go-live-back"></button></div>
                            <button type="button" class="pl-live go-live-btn" hidden>Go to live</button>
                            <span class="pl-time rp-end pig-amount"></span>
                        </div>
                        <div class="pl-list hidden" role="group" aria-label="Audio & subtitles"></div>
                    </div>
                </div>
                <div class="recording-player-status" hidden></div>
            </div>
        `;
    }

    /** A game is both sides with "v" where the live player has the score: a recording never says how it ended. */
    static whatHtml(row, look) {
        if (!row) return '<div class="pl-text"><p class="pl-title">Recording</p></div>';
        const e = UI.escape, meta = [look.from, row.started_at ? UI.dateTime(row.started_at) : ''].filter(Boolean).join(' · ');
        if (look.teams) {
            const [a, b] = look.teams.map((t, i) => ({ badge: SportView.badge(t.name, t.logo, 56, look.league),
                name: `<span class="pl-side">${e(t.name)}</span>${look.followed.includes(i) ? '<span class="star" aria-hidden="true">★</span>' : ''}` }));
            return `<div class="rp-game"><div class="pl-game">${a.badge}${a.name}<span class="pl-score none">v</span>${b.name}${b.badge}</div><p class="pl-detail">${e(meta)}</p></div>`;
        }
        return `${look.image ? `<span class="pl-tile"><img src="${e(look.image)}" alt=""></span>` : ''}<div class="pl-text"><p class="pl-title">${e(row.title)}</p><p class="pl-detail">${e(meta)}</p></div>`;
    }

    static autoSkip() {
        try { return localStorage.getItem(RecordingControls.AUTO_SKIP_KEY) === '1'; } catch (e) { return false; }
    }

    /** `close`: closes the player; `clock`: seconds as h:mm:ss; `watching`: it is still being recorded. */
    constructor(overlay, { id, watching, close, clock }) {
        Object.assign(this, { overlay, id, watching, close, clock });
        this.off = new AbortController();
        this.sheets = new Map();
        this.box = this.$('.recording-player-box');
        this.video = this.$('video');
        this.layer = this.$('.pl-controls');
        this.scrub = this.$('.rp-scrub');
        this.list = this.$('.pl-list');
        if (!this.layer || !this.video) return;
        this.onPress('.rp-play', () => this.toggle());
        this.onPress('.rp-back', () => this.skip(-RecordingControls.SKIP_S));
        this.onPress('.rp-forward', () => this.skip(RecordingControls.SKIP_S));
        this.onPress('.rp-full', () => this.fullScreen());
        this.onPress('.rp-float', () => this.float());
        this.onPress('.rp-mute', () => { this.video.muted = !this.video.muted; });
        this.onPress('.rp-audio', () => (this.listOpen() ? this.closeList() : this.openList()));
        this.onPress('.rp-auto', () => {
            try { localStorage.setItem(RecordingControls.AUTO_SKIP_KEY, RecordingControls.autoSkip() ? '0' : '1'); } catch (e) { /* storage blocked: stays off */ }
            this.drawAutoSkip();
        });
        this.$('.rp-auto').hidden = watching; // breaks are looked for once it has finished
        this.$('.rp-float').hidden = !this.canFloat(); // Firefox has a button of its own on the picture
        this.drawAutoSkip();
        this.initVolume();
        this.initVisibility();
        this.initScrub();
        const draw = () => this.draw();
        for (const type of ['timeupdate', 'durationchange', 'progress', 'seeking', 'play', 'pause']) this.on(this.video, type, draw);
        const loading = (on) => () => this.$('.watch-loading').classList.toggle('show', on);
        this.on(this.video, 'waiting', loading(true));
        for (const type of ['canplay', 'playing', 'error', 'emptied']) this.on(this.video, type, loading(false));
        const landed = () => setTimeout(() => this.unfloat(), 0); // closing its window pauses the picture first
        this.pausedAt = 0;
        this.on(this.video, 'pause', () => { this.pausedAt = Date.now(); });
        this.on(this.video, 'leavepictureinpicture', landed);
        this.on(this.video, 'webkitpresentationmodechanged', () => { if (this.video.webkitPresentationMode === 'inline') landed(); });
        this.on(window, 'channelChanged', () => { if (this.floating) this.close(); }); // live TV starts: one thing plays
        this.$('.pl-what').querySelectorAll('img').forEach(img => this.on(img, 'error', () => (img.closest('.pl-tile') || img).remove()));
        this.draw();
        this.show();
    }

    $(selector) { return this.overlay.querySelector(selector); }
    on(target, type, run) { target.addEventListener(type, run, { signal: this.off.signal }); }
    onPress(selector, run) { this.on(this.$(selector), 'click', (e) => { e.stopPropagation(); run(); }); }

    destroy() {
        this.off.abort();
        clearTimeout(this.hideTimer);
        clearTimeout(this.thumbsTimer);
        for (const url of this.sheets.values()) if (typeof url === 'string') URL.revokeObjectURL(url);
        this.sheets.clear();
        this.gone = true;
    }

    // ---------- where it is ----------

    /** How far it can be moved, in the picture's own seconds; one still being recorded grows. Null: not known yet. */
    range() {
        const { duration, seekable } = this.video;
        if (Number.isFinite(duration) && duration > 0) return { from: 0, to: duration };
        if (!seekable || !seekable.length) return null;
        const to = seekable.end(seekable.length - 1), from = seekable.start(0);
        return Number.isFinite(to) && to > from ? { from, to } : null;
    }

    draw() {
        const range = this.range(), now = this.dragTo ?? this.video.currentTime;
        const at = range ? Math.min(1, Math.max(0, (now - range.from) / (range.to - range.from))) : 0;
        this.$('.rp-now').textContent = range ? this.clock(now) : '';
        this.$('.rp-end').textContent = range ? this.clock(range.to) : '';
        this.scrub.style.setProperty('--at', String(at));
        this.scrub.setAttribute('aria-valuemax', String(Math.floor(range ? range.to : 0)));
        this.scrub.setAttribute('aria-valuenow', String(Math.floor(now || 0)));
        this.scrub.setAttribute('aria-valuetext', range ? `${this.clock(now)} of ${this.clock(range.to)}` : '');
        this.$('.rp-back').disabled = !range || now <= range.from + 1;
        this.$('.rp-forward').disabled = !range || now >= range.to - 1;
        const play = this.$('.rp-play'), paused = this.video.paused;
        play.classList.toggle('is-paused', paused);
        play.setAttribute('aria-label', paused ? 'Play' : 'Pause');
    }

    seek(to) {
        const range = this.range();
        if (range) this.video.currentTime = Math.min(range.to, Math.max(range.from, to));
        this.draw();
    }

    skip(by) { this.seek(this.video.currentTime + by); }

    toggle() {
        if (this.video.paused) this.video.play()?.catch?.(() => { });
        else this.video.pause();
    }

    // ---------- the line ----------

    /** Pressed or dragged, the picture moves when it is let go; the preview shows where that is. */
    initScrub() {
        const at = (e) => {
            const range = this.range(), box = this.scrub.getBoundingClientRect();
            if (!range || !box.width) return null;
            const part = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
            return range.from + part * (range.to - range.from);
        };
        const drop = () => { this.dragTo = null; this.preview(null); this.draw(); };
        this.dragTo = null;
        this.on(this.scrub, 'pointerdown', (e) => {
            if (e.button || at(e) === null) return;
            this.scrub.setPointerCapture?.(e.pointerId);
            this.dragTo = at(e);
            this.preview(this.dragTo);
            this.draw();
        });
        this.on(this.scrub, 'pointermove', (e) => {
            if (this.dragTo === null && e.pointerType === 'touch') return;
            const to = at(e);
            if (this.dragTo !== null && to !== null) { this.dragTo = to; this.draw(); }
            this.preview(to);
            this.show();
        });
        this.on(this.scrub, 'pointerup', () => {
            const to = this.dragTo;
            if (to === null) return;
            drop();
            this.seek(to);
            this.show();
        });
        this.on(this.scrub, 'pointercancel', drop);
        this.on(this.scrub, 'pointerleave', () => { if (this.dragTo === null) this.preview(null); });
        this.on(this.scrub, 'click', (e) => e.stopPropagation());
    }

    /** The time under the pointer, with the picture there once the server has made its previews. Null: none. */
    preview(to) {
        const box = this.$('.rp-preview'), range = this.range();
        this.previewing = to;
        box.hidden = to === null || !range;
        if (box.hidden) return;
        if (!this.watching) this.askThumbs();
        box.querySelector('b').textContent = this.clock(to);
        this.scrub.style.setProperty('--preview', String((to - range.from) / (range.to - range.from)));
        const picture = box.querySelector('.rp-picture'), cell = this.thumbs && RecordingControls.cellAt(this.thumbs, to);
        const sheet = cell ? this.sheet(cell.sheet) : null;
        picture.hidden = !sheet;
        if (!sheet) return;
        const m = this.thumbs;
        picture.style.backgroundImage = `url("${sheet}")`;
        picture.style.backgroundSize = `${m.columns * 100}% ${m.rows * 100}%`;
        picture.style.backgroundPosition = `${m.columns > 1 ? cell.column / (m.columns - 1) * 100 : 0}% ${m.rows > 1 ? cell.row / (m.rows - 1) * 100 : 0}%`;
    }

    /** Which sheet, and where on it, holds the picture for `sec`. */
    static cellAt(m, sec) {
        if (!m.count) return null;
        const k = Math.min(m.count - 1, Math.max(0, Math.floor(sec / m.intervalSec))), per = m.columns * m.rows;
        return { sheet: Math.floor(k / per), column: k % per % m.columns, row: Math.floor(k % per / m.columns) };
    }

    /** Asked for when the line is first pointed at, and again while the server makes them. Without them: the time only. */
    async askThumbs() {
        if (this.thumbsAsked) return;
        this.thumbsAsked = true;
        let wait = 0;
        try {
            const answer = await API.recordings.getThumbnails(this.id);
            if (this.gone) return;
            if (answer && answer.status === 'ready') { this.thumbs = answer; this.preview(this.previewing); }
            else wait = Number(answer && answer.retryAfterSec) || 5;
        } catch (err) {
            if (err && err.status === 503) wait = 10; // busy, or the folder is slow to answer
        }
        if (wait && !this.gone) this.thumbsTimer = setTimeout(() => { this.thumbsAsked = false; }, wait * 1000);
    }

    /** A sheet's address in this page, or null while it is fetched. */
    sheet(n) {
        const held = this.sheets.get(n), path = this.thumbs.sheets[n];
        if (typeof held === 'string') return held;
        if (held || !path) return null;
        this.sheets.set(n, true);
        API.recordings.getThumbnailSheet(path).then((blob) => {
            if (this.gone) return;
            this.sheets.set(n, URL.createObjectURL(blob));
            this.preview(this.previewing);
        }).catch(() => {
            if (this.gone) return;
            // made again meanwhile, under new addresses: ask for the list once more, in a while
            this.thumbs = null;
            this.sheets.delete(n);
            this.thumbsTimer = setTimeout(() => { this.thumbsAsked = false; }, 10000);
        });
        return null;
    }

    // ---------- shown and hidden ----------

    initVisibility() {
        // Not mousemove: the browser makes one up before a tap's click, and the tap would press what it brought up
        this.on(this.box, 'pointermove', (e) => { if (e.pointerType !== 'touch') this.show(); });
        this.on(this.box, 'focusin', () => this.show());
        this.on(this.box, 'focusout', () => this.fadeLater());
        // As they were when the finger came down
        this.on(this.box, 'pointerdown', (e) => { this.touched = e.pointerType === 'touch'; this.tapShows = this.layer.classList.contains('hidden'); });
        // A tap that finds the controls fading, or gone, only brings them back
        this.box.addEventListener('click', (e) => {
            // detail 0 is a key's press: what the last tap left says nothing about it (#564)
            if (e.detail === 0 || !this.touched || !this.tapShows || !this.layer.contains(e.target)) return;
            e.stopPropagation();
            e.preventDefault();
            this.show();
        }, { capture: true, signal: this.off.signal });
        this.on(this.box, 'click', (e) => {
            const onPicture = e.target === this.video || e.target === this.layer || e.target.classList.contains('pl-mid');
            if (this.listOpen()) { if (!this.list.contains(e.target)) this.closeList(); return; }
            // By touch the first tap shows the controls and the next hides them; a mouse has them already, and pauses
            if (onPicture && this.touched) { if (this.tapShows) this.show(); else this.hide(); return; }
            this.show();
            if (onPicture && !this.busy()) this.toggle();
        });
        this.on(this.box, 'dblclick', (e) => { if (!e.target.closest('button, input, .pl-pill, .pl-card')) this.fullScreen(); });
        for (const type of ['play', 'pause']) this.on(this.video, type, () => this.show());
    }

    /** Preparing, or a failure with Try again, is on the screen: Close stays in reach. */
    busy() { return this.$('.recording-player-status').hidden === false; }

    show() {
        if (!this.layer) return;
        this.layer.classList.remove('hidden');
        this.box.classList.remove('no-pointer');
        this.fadeLater();
    }

    fadeLater() {
        clearTimeout(this.hideTimer);
        this.hideTimer = setTimeout(() => this.hide(), RecordingControls.HIDE_MS);
    }

    hide() {
        if (this.video.paused || this.busy() || this.listOpen() || this.dragTo !== null) return;
        if (this.layer.querySelector(':focus-visible')) return; // a control that fades loses the focus
        this.layer.classList.add('hidden');
        this.box.classList.add('no-pointer');
        this.preview(null);
    }

    // ---------- volume, full screen, picture in picture ----------

    initVolume() {
        const slider = this.$('.rp-volume'), video = this.video;
        try {
            const saved = localStorage.getItem(RecordingControls.VOLUME_KEY), volume = Number(saved);
            if (saved !== null && volume >= 0 && volume <= 100) video.volume = volume / 100;
        } catch (e) { /* storage blocked: full */ }
        const draw = () => { slider.value = video.muted ? 0 : Math.round(video.volume * 100); };
        this.on(slider, 'input', () => {
            video.volume = slider.value / 100;
            video.muted = video.volume === 0;
        });
        this.on(slider, 'click', (e) => e.stopPropagation());
        this.on(video, 'volumechange', draw);
        draw();
    }

    fullScreen() {
        const el = this.box;
        if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
        else if (el.requestFullscreen) el.requestFullscreen().catch(() => { });
        else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
        else this.video.webkitEnterFullscreen?.(); // an iPhone: its own player
    }

    canFloat() {
        return document.pictureInPictureEnabled === true
            || (typeof this.video.webkitSupportsPresentationMode === 'function' && this.video.webkitSupportsPresentationMode('picture-in-picture'));
    }

    /** The picture floats over the other pages; back in its window, or closed there, is unfloat(). */
    async float() {
        try {
            if (document.pictureInPictureEnabled) await this.video.requestPictureInPicture();
            else this.video.webkitSetPresentationMode('picture-in-picture');
        } catch (err) {
            if (!this.gone) UI.toast('The picture could not be floated.', { kind: 'error' });
            return;
        }
        if (this.gone) return;
        this.floating = true;
        this.closeList();
        this.overlay.hidden = true;
        this.onFloat?.(true);
    }

    unfloat() {
        if (!this.floating || this.gone) return;
        this.floating = false;
        // #564: paused just now, its window was closed; paused a while ago, the person paused it and has come back
        if (this.video.paused && Date.now() - this.pausedAt < 500) { this.close(); return; }
        this.overlay.hidden = false;
        this.onFloat?.(false);
        this.show();
    }

    // ---------- Auto-skip, and Audio & subtitles ----------

    drawAutoSkip() {
        const button = this.$('.rp-auto'), on = RecordingControls.autoSkip();
        button.setAttribute('aria-pressed', String(on));
        button.querySelector('b').textContent = on ? 'On' : 'Off';
    }

    listOpen() { return !!this.list && !this.list.classList.contains('hidden'); }

    openList() {
        const tracks = VideoPlayer.prototype.audioTracks.call({ hls: this.overlay._hls, video: this.video });
        const texts = [...(this.video.textTracks || [])].filter(t => t.kind === 'subtitles' || t.kind === 'captions');
        const showing = texts.find(t => t.mode === 'showing');
        const groups = [
            ['Audio', tracks.length > 1 ? tracks.map(t => ({ label: t.label, on: t.selected, pick: t.select })) : []],
            ['Subtitles', [{ label: 'Off', on: !showing, pick: () => { } }, ...texts.map((t, i) => ({ label: t.label || t.language || `Track ${i + 1}`, on: t === showing, pick: () => { t.mode = 'showing'; } }))]
                .map(o => ({ ...o, pick: () => { texts.forEach(t => { t.mode = 'hidden'; }); o.pick(); } }))]
        ];
        this.list.replaceChildren();
        for (const [name, options] of groups) {
            if (!options.length) continue;
            const title = document.createElement('h3');
            title.className = 'captions-menu-title';
            title.textContent = name;
            this.list.append(title, ...options.map((o) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = `captions-option${o.on ? ' active' : ''}`;
                button.setAttribute('aria-pressed', String(!!o.on));
                button.textContent = o.label;
                button.addEventListener('click', (e) => { e.stopPropagation(); o.pick(); this.closeList(); });
                return button;
            }));
        }
        this.list.classList.remove('hidden');
        this.box.classList.add('list-open');
        this.$('.rp-audio').setAttribute('aria-expanded', 'true');
        this.list.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
    }

    closeList() {
        if (!this.listOpen()) return;
        const inside = this.list.contains(document.activeElement);
        this.list.classList.add('hidden');
        this.box.classList.remove('list-open');
        this.$('.rp-audio').setAttribute('aria-expanded', 'false');
        if (inside) this.$('.rp-audio').focus({ preventScroll: true });
        this.show();
    }

    // ---------- the keys ----------

    /** True when the key was for the controls. The live player's keys, with ← and → moving 10 seconds. */
    key(e) {
        if (!this.layer || this.floating) return false;
        if (e.key === 'Escape') { // with no list open it closes the player
            if (!this.listOpen()) return false;
            this.closeList();
            return true;
        }
        if (e.ctrlKey || e.metaKey || e.altKey || e.target?.matches?.('input')) return false;
        if (e.key === ' ' && e.target?.closest?.('button')) return false; // that button's
        this.show(); // any key is a way back to them without a mouse
        const range = this.range();
        const run = {
            ' ': () => this.toggle(), k: () => this.toggle(), f: () => this.fullScreen(),
            m: () => { this.video.muted = !this.video.muted; },
            ArrowLeft: () => this.skip(-RecordingControls.SKIP_S), ArrowRight: () => this.skip(RecordingControls.SKIP_S),
            ArrowUp: () => { this.video.volume = Math.min(1, this.video.volume + 0.1); },
            ArrowDown: () => { this.video.volume = Math.max(0, this.video.volume - 0.1); },
            Home: () => range && this.seek(range.from), End: () => range && this.seek(range.to)
        }[e.key];
        if (!run || this.busy() || (this.listOpen() && /^Arrow/.test(e.key))) return false;
        e.preventDefault();
        run();
        this.show();
        return true;
    }
}
