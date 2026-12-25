/**
 * Favourite, Record, Last channel, and a question asked inside the player.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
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
        // Safari plays HLS itself: its audio tracks are the element's.
        const native = this.video && this.video.audioTracks;
        if (native && typeof native.addEventListener === 'function') {
            for (const type of ['addtrack', 'removetrack', 'change']) native.addEventListener(type, () => this.updateAudioTracks());
        }
        this.updatePlayerActions();
    },

    /** Codex r6: the shared favourites (favouriteStore.js); the heart follows them. */
    favStore() {
        if (typeof FavouriteStore === 'undefined') return null;
        const store = FavouriteStore.shared();
        if (this._favStore !== store) {
            this._favStore = store;
            store.subscribe(() => { this.updatePlayerActions(); this.drawCard(); });
        }
        return store;
    },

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
    },

    /** A short notice inside the player (seen in fullscreen too, as the Apple player's): what an action did. */
    playerNotice(message, { kind = 'info' } = {}) {
        if (!this.container) return;
        const doc = this._document || document;
        if (!doc || typeof doc.createElement !== 'function') return;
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
    },

    hidePlayerNotice() {
        if (this._noticeTimer) clearTimeout(this._noticeTimer);
        this._noticeTimer = null;
        this._noticeEl?.classList.add('hidden');
    },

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
    },

    /**
     * What is on the playing channel at a moment of its broadcast: the guide's loaded window, else the channel row's own
     * now and next. Null when unknown. `detail`: "Series 2 · Episode 5 · The Long Way Home", what the guide says of the episode.
     */
    programmeAt(at) {
        const channel = this.currentChannel;
        if (!channel) return null;
        const guide = window.app && window.app.epgGuide;
        const p = (guide?.getProgrammesFor?.(channel) || []).find(x => x.startMs <= at && x.stopMs > at);
        if (p) {
            return { title: p.title, description: p.description || '', detail: [VideoPlayer.episodeWords(p.episode), p.subtitle].filter(Boolean).join(' · '),
                start: p.startMs, stop: p.stopMs, guideId: guide.guideIdFor ? guide.guideIdFor(channel) : null };
        }
        const n = [channel.now, channel.next].find(x => x && x.title && x.startTime <= at && x.endTime > at);
        return n ? { title: n.title, description: n.description || '', detail: '', start: n.startTime, stop: n.endTime, guideId: channel.tvgId || null } : null;
    },

    /** What is on the playing channel now. */
    currentProgramme() {
        return this.programmeAt(Date.now());
    },

    /**
     * Record this programme: the programme on air now on the playing channel, through the schedule call the Guide uses,
     * with the household's default buffers (left out, so the server applies them). Scheduling the same programme twice
     * gives back the one already scheduled. A clash is said at once (#12).
     */
    async recordThis() {
        const channel = this.currentChannel;
        if (!channel || this._recordBusy) return;
        if (this.inEarlierProgramme()) return; // the button is off (drawProgress)
        const programme = this.currentProgramme();
        if (!programme) { this.playerNotice('No programme information to record.'); return; }
        this._recordBusy = true;
        this.hidePlayerNotice(); // #682: a success says nothing, so an earlier failure's line must not stay over it
        try {
            // A cancel of it still waiting for its Undo (made in the Guide or Recordings a moment ago) is undone.
            await UI.keepBooking({ sourceId: channel.sourceId, channelItemId: channel.id, stableId: channel.stableId, programStart: programme.start });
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
            // #682: a plain success says nothing.
            if (clashes) this.playerNotice(`Recording scheduled: ${programme.title}. It clashes with ${clashes} other recording${clashes === 1 ? '' : 's'} (see Recordings): one will wait or be missed.`);
        } catch (err) {
            const words = typeof UI !== 'undefined' && UI.errorText ? UI.errorText(err, 'Could not schedule the recording.') : 'Could not schedule the recording.';
            this.playerNotice(words, { kind: 'error' });
        } finally {
            this._recordBusy = false;
        }
    },

    /** The channel selected before this one, when it is another channel. */
    previousChannel() {
        const previous = this._previousChannel;
        if (!previous || this.channelKey(previous) === this.channelKey(this.currentChannel)) return null;
        return previous;
    },

    /** Back to the previous channel (selected in the list, so the list and the player agree); the two then swap. */
    lastChannel() {
        const previous = this.previousChannel();
        if (!previous) return;
        const list = window.app && window.app.channelList;
        if (list && typeof list.selectChannel === 'function') list.selectChannel({ channelId: previous.id, sourceId: previous.sourceId, stableId: previous.stableId });
        else this.play(previous, null);
    },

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
    },

    /**
     * The person left the player (the banner would be left behind in a hidden player), or another question replaces it. A clash question is simply
     * cancelled. The recording-due question is cancelled without counting as a decline, and asked again at the next
     * check (which uses confirm() while the player is hidden): a recording must never be silently declined.
     */
    abandonPrompt() {
        if (!this._prompt) return;
        if (this._prompt.kind === 'recording') this._promptAbandoned = true;
        this._prompt.resolve(false);
    },

    /** A pending question is answered "no" when a newer play or a stop takes its place. */
    cancelPrompt() {
        if (this._prompt) this._prompt.resolve(false);
    }
});
