/**
 * Games mode (#334): the live games beside a game played from Sport.
 * One part of ChannelList (components/ChannelList.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<ChannelList>} */
const ChannelListLiveGames = {
    /** Codex r5: Try again on a failed game: the same game is pending again (Watching follows on `playing`). */
    resumeGame(ended, channel) {
        const g = this.games;
        if (!g || !ended || !ended.channel || !channel) return false;
        const same = String(ended.channel.sourceId) === String(channel.sourceId)
            && (ended.channel.stableId && channel.stableId ? ended.channel.stableId === channel.stableId : String(ended.channel.id) === String(channel.id));
        if (!same) return false;
        g.requested = { id: ended.id, channel: ended.channel, game: ended.game || null };
        this.renderGames();
        return true;
    },

    /** Codex r4: games mode is the view shown (not its Channels view): prev/next and channel keys step the games. */
    gamesShown() {
        return !!this.games && this.games.view !== 'channels';
    },

    /**
     * Codex r3: games mode's "Watching" follows what plays. The requested game becomes the one watched when its channel
     * plays (a snapshot of it is kept, so a feed that leaves it out still lists it); nothing playing, or another channel,
     * and no game is watched.
     */
    syncWatching() {
        const g = this.games;
        if (!g) return;
        const before = g.gameId;
        if (g.requested && this.isPlaying(g.requested.channel)) {
            // Codex r4: the snapshot was taken when the game was requested (the feed may have changed since)
            g.gameId = g.requested.id;
            g.watching = { channel: g.requested.channel, game: g.requested.game || null };
            g.requested = null;
        } else if (g.gameId && !(g.watching && this.isPlaying(g.watching.channel))) {
            // Codex r4: nothing (or something else) plays: the game is no longer watched, but stays asked for, so an
            // automatic reconnect of the same channel restores it. Stop, cancel and failure end it (playEnded).
            if (!g.requested && g.watching) g.requested = { id: g.gameId, channel: g.watching.channel, game: g.watching.game };
            g.gameId = null;
            g.watching = null;
        }
        if (g.gameId !== before) this.renderGames();
    },

    // ---------- #334 (D-67): games mode, the sidebar of a game played from Sport ----------

    /**
     * A game played from Sport: the sidebar lists the live games instead of the channels until a channel is chosen
     * elsewhere. `front` is the C-R answer, `prefs` the account's Hide scores choice as Sport read it ({ known, spoilerFree }).
     */
    startGames({ gameId, front, prefs, received }) {
        if (!front || !Array.isArray(front.games)) return;
        // Codex r3: the game asked for is requested; it is watched (gameId) once the player says its channel plays
        const asked = gameId ? front.games.find(x => x && x.id === gameId) : null;
        const ch = asked ? this.gameChannel(asked) : null;
        this.games = { gameId: null, requested: gameId ? { id: gameId, channel: ch ? { sourceId: ch.sourceId, stableId: ch.stableId || null, id: ch.id } : null,
            game: asked ? ChannelList.gameSnapshot(asked) : null } : null, watching: null, front,
            prefs: { known: !!(prefs && prefs.known), spoilerFree: !(prefs && prefs.spoilerFree === false) },
            received: Number.isFinite(received) ? received : Date.now(), dropped: new Set(), view: 'games' };
        this.scheduleGamesRefresh();
        this.render();
        this.syncWatching(); // already playing (a channel chosen before games mode began): watched at once
    },

    /** Back to the channels (`draw` false: the caller draws). */
    endGames(draw = true) {
        if (!this.games) return;
        clearTimeout(this.games.timer);
        clearTimeout(this.games.boundary);
        this.games = null;
        this.syncGamesSwitch();
        if (draw) this.render();
    },

    /** Hidden scores: the account's choice, or the answer's own spoilerFree (SportView.hidden, the Sport page's rule). */
    gamesHide() {
        const g = this.games;
        return !g || SportView.hidden({ known: g.prefs.known, preference: g.prefs.spoilerFree, answer: g.front.spoilerFree === true });
    },

    /**
     * The live games (live, a break, suspended, or on air), followed ones first; each part in the account's sport order
     * (rule 48: the order of the sports it follows), then the feed's order; the game playing stays listed.
     */
    liveGames(now = this.gamesNow()) {
        if (!this.games) return [];
        const front = this.games.front;
        // Codex r2: one airing snapshot (`now`): a game a channel airs now is listed even if its cached status is not
        // live yet; a competition under way is listed (saying why it cannot play); the game playing stays listed
        const keep = (id) => id === this.games.gameId || id === (this.games.requested && this.games.requested.id);
        const all = front.games.filter(g => g && !this.games.dropped.has(g.id)
            && (this.gameAiring(g, now) || SportView.showsLive(g) || keep(g.id)));
        // Codex r3: the feed left out the game still playing: its snapshot, disabled, no scores and no live marker
        const w = this.games.watching;
        if (this.games.gameId && w && w.game && !all.some(g => g.id === this.games.gameId)) all.push({ ...w.game, snapshot: true, status: 'unknown' });
        // Codex r6: the same for a game asked for again (Try again) while it buffers: its saved snapshot, not tunable here
        const r = this.games.requested;
        if (!this.games.gameId && r && r.game && !all.some(g => g.id === r.id)) all.push({ ...r.game, snapshot: true, status: 'unknown' });
        // Codex 8: the account's sport priority as the server sends it (sportOrder, rule 48); an answer without one falls
        // back to the followed sports in the answer's order (sports[], then any only a rail names)
        const order = [];
        const given = Array.isArray(front.sportOrder) && front.sportOrder.length ? front.sportOrder
            : [...(front.sports || []).map(x => x.sport || x.league), ...(front.rails || []).map(r => r.sport || r.league)];
        for (const s of given) if (s && !order.includes(s)) order.push(s);
        const rank = (g) => { const i = order.indexOf(g.sport || SportView.sportOf(g.league, null, front)); return i < 0 ? order.length : i; };
        const byOrder = (list) => list.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map(x => x.g);
        return [...byOrder(all.filter(g => g.followed === true)), ...byOrder(all.filter(g => g.followed !== true))];
    },

    /**
     * One game's row (D-85, Q7 C: the Sport row design, rule 47): both sides (badge or disc, the name, a star right after a
     * followed one, the score), then the status column: a red dot and the clock while live, and "League · channel" (or
     * "League · Watching" for the game playing). A followed game is tinted (S4); a recording is the rose mark in the
     * top-right corner (ring: set to record, filled: recording, rule 14). No row is selected (rule 26): the game playing
     * says so in words and aria-current. A long score shows its short part (SportView.splitScore); the label has it whole.
     */
    gameItemHtml(g, { active = false, hide = true, front = null, now = Date.now() } = {}) {
        const e = UI.escape, V = SportView;
        const rec = g.recording && g.recording.status ? g.recording : null;
        const recording = !!rec;
        // Codex 7: a Record rule waiting for the guide to list the game (C-R recordWhenListed) is the rose ring too
        const waiting = !rec && !!(g.recordWhenListed && g.recordWhenListed.ruleId != null);
        const snap = g.snapshot === true; // Codex r3: the game watched, left out by the feed: what is kept, no more
        const sc = recording || snap ? null : V.scores(g, front, hide);
        const two = Array.isArray(g.competitors) && g.competitors.length === 2;
        const names = ((front && front.follows) || []).map(f => f.name);
        const starred = g.followed === true ? V.followedSides(g, names) : [];
        let sides;
        if (two) {
            sides = g.competitors.map((c, i) => `<span class="gr-s">${V.badge(c.name, c.logo, 24, g.league)}<span class="gr-n">${e(c.name)}</span>`
                + `${starred.includes(i) ? V.star() : ''}<span class="gr-sc pig-amount">${sc ? e(V.splitScore(sc[i]).main) : ''}</span></span>`).join('');
        } else {
            sides = `<span class="gr-s one">${V.leagueBadge(g.league || '')}<span class="gr-n">${e(g.session ? `${g.title} · ${g.session}` : g.title)}</span>`
                + `${g.followed === true ? V.star() : ''}</span>`;
        }
        // Codex 6: the red dot and Play only when a channel airs it now (the click's check, on the server's clock); a
        // competition under way with no airing says why instead
        const airing = !snap && this.gameAiring(g, now);
        const live = airing;
        const clock = snap ? '' : V.cardClock(g, front, hide, !two);
        const best = g.channels && g.channels[0];
        const ev = best && !snap ? V.event(g) : null;
        const why = snap ? 'Not in the latest scores' : airing ? best.name
            : ev && ev.start <= now && now < ev.end && !this.gameChannel(g) ? 'Not in your channel list'
            : ev && ev.start > now ? `${best.name} at ${UI.time(ev.start)}`
                : ev && ev.end <= now ? 'Ended on your channels'
                    : g.availability === 'unavailable' ? 'Channel unavailable' : 'Not on your channels';
        // the game playing says Watching (aria-current); whether it can be chosen is the airing alone
        const where = active ? (airing ? 'Watching' : `Watching · ${why}`) : why;
        const detail = [g.league, where].filter(Boolean).join(' · ');
        const recWords = rec ? (rec.status === 'recording' ? 'Recording' : 'Set to record') : waiting ? 'Records when it’s listed' : '';
        const label = [g.title, recording ? recWords : (sc ? sc.join(' to ') : ''), waiting ? recWords : '', clock].filter(Boolean).join(', ');
        const mark = rec ? `<span class="gr-rec${rec.status === 'recording' ? ' on' : ''}" role="img" aria-label="${e(recWords)}"></span>`
            : waiting ? `<span class="gr-rec wait" role="img" aria-label="${e(recWords)}"></span>` : '';
        const playable = airing;
        return `<div class="gr-row${g.followed === true ? ' fol' : ''}" data-game-id="${e(g.id)}">`
            + `<button type="button" class="gr-b" id="gr-game-${e(g.id)}" data-gr-game="${e(g.id)}" aria-label="${e(playable ? `Play ${label}` : `${label}, ${where}`)}"`
            + `${playable ? '' : ' aria-disabled="true"'}${active ? ' aria-current="true"' : ''}>`
            + `<span class="gr-sides">${sides}</span>`
            + `<span class="gr-st"><span class="gr-1${live ? ' live' : ''}">${live ? '<span class="live-dot" aria-hidden="true"></span>' : ''}${e(clock)}</span>`
            + `<span class="gr-2">${e(detail)}</span></span>`
            + `</button>${mark}</div>`;
    },

    /** Draw the live games in the channel list's place: the Channels / Live games pills, the heading, the rows. */
    /** A game a channel airs now (the Sport page's Watch check on the server's clock, as playGame's). */
    gameAiring(g, now = this.gamesNow()) {
        // Codex r3: airs now and its channel is in the enabled library (not only the Channels view's source filter);
        // the draw and the click both ask this
        return !!g && g.snapshot !== true && SportView.action(g, now) === 'watch' && !!this.gameChannel(g);
    },

    /** A game's preferred channel (channels[0]) in the whole enabled library, by source and stable identity; or null. */
    gameChannel(g) {
        const best = g && Array.isArray(g.channels) ? g.channels[0] : null;
        if (!best) return null;
        const key = (c) => `${c.sourceId}:${c.stableId || c.id}`;
        return (this.libraryChannels || this.channels || []).find(c => key(c) === key(best)) || null;
    },

    /** Codex 5: the Channels / Live games switch, in both views of a games session; `view` is the one shown. */
    gamesTabsHtml(view) {
        const tab = (v, words) => `<button type="button" class="gr-tab${view === v ? ' is-selected' : ''}" id="gr-tab-${v}" data-gr-tab="${v}" aria-pressed="${view === v}">${words}</button>`;
        return `<div class="gr-tabs" role="group" aria-label="Show">${tab('channels', 'Channels')}${tab('games', 'Live games')}</div>`;
    },

    /** Show the games session as its live games or as the channels (the switch); the session goes on either way. */
    showGamesView(view) {
        if (!this.games || this.games.view === view) return;
        this.games.view = view;
        this.render();
    },

    /** Codex 5: what has keyboard focus in the games list, by identity (a tab, or a game and its place), or null. */
    gamesFocus(el = typeof document !== 'undefined' ? document.activeElement : null) {
        if (!el || !this.container || !this.container.contains(el) || !el.getAttribute) return null;
        const tab = el.getAttribute('data-gr-tab');
        if (tab) return { tab };
        const game = el.getAttribute('data-gr-game');
        if (game === null || game === undefined) return null;
        return { game, index: [...this.container.querySelectorAll('[data-gr-game]')].indexOf(el) };
    },

    /** Focus the same tab or game again after a redraw; a game gone: the row now at its place; else the shown tab. */
    restoreGamesFocus(f) {
        if (!f || !this.container) return;
        const q = (v) => String(v).replace(/["\\]/g, '\\$&');
        let target = f.tab ? this.container.querySelector(`[data-gr-tab="${q(f.tab)}"]`) : this.container.querySelector(`[data-gr-game="${q(f.game)}"]`);
        if (!target && f.game !== undefined) {
            const all = this.container.querySelectorAll('[data-gr-game]');
            if (all.length) target = all[Math.min(Math.max(f.index, 0), all.length - 1)];
        }
        if (!target) target = (document.getElementById('channel-mode-switch') || this.container).querySelector('.gr-tab.is-selected');
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    },

    /**
     * Codex 5/3: the Channels / Live games switch, outside the list (#channel-mode-switch above #channel-list), so the
     * list's empty, loading and error states never take it away. Its tabs are updated in place, so focus stays on them.
     */
    syncGamesSwitch() {
        const el = typeof document !== 'undefined' ? document.getElementById('channel-mode-switch') : null;
        if (!el) return;
        if (!this.games) { el.hidden = true; el.innerHTML = ''; return; }
        const view = this.games.view === 'channels' ? 'channels' : 'games';
        const tabs = el.querySelectorAll('[data-gr-tab]');
        if (!tabs.length) el.innerHTML = this.gamesTabsHtml(view);
        for (const tab of tabs) {
            const on = tab.getAttribute('data-gr-tab') === view;
            tab.classList.toggle('is-selected', on);
            tab.setAttribute('aria-pressed', String(on));
        }
        el.hidden = false;
        if (!this._switchWired && el.addEventListener) {
            this._switchWired = true;
            el.addEventListener('click', (ev) => {
                const tab = ev.target && ev.target.closest ? ev.target.closest('[data-gr-tab]') : null;
                if (tab) this.showGamesView(tab.getAttribute('data-gr-tab'));
            });
        }
    },

    /** Codex 4: redraw the games at the next airing start or end the last answer knows, with or without a new feed. */
    scheduleGamesBoundary() {
        const g = this.games;
        if (!g) return;
        clearTimeout(g.boundary);
        g.boundary = null;
        const now = this.gamesNow();
        let next = Infinity;
        for (const x of g.front.games || []) {
            const ev = x && SportView.event(x);
            if (ev) for (const t of [ev.start, ev.end]) if (Number.isFinite(t) && t > now && t < next) next = t;
        }
        if (next === Infinity) return;
        g.boundary = setTimeout(() => { if (this.games === g) { g.boundary = null; this.renderGames(); } }, Math.min(next - now + 50, 2147483647));
    },

    renderGames() {
        if (!this.games || !this.container) return;
        this.syncGamesSwitch();
        this.scheduleGamesBoundary();
        if (this.games.view === 'channels') return; // the channels are shown: the next switch back draws the games
        const now = this.gamesNow(), games = this.liveGames(now), hide = this.gamesHide(), front = this.games.front;
        const focus = this.gamesFocus();
        this.firstRun?.stop?.();
        const live = games.filter(g => this.gameAiring(g, now)).length;
        let html = '<div class="channel-list-content live-games">'
            + `<h2 class="live-games-head"><b>Live games</b>${live ? `<span> · <span class="pig-amount">${live}</span> live</span>` : ''}</h2>`;
        if (!games.length) html += '<p class="live-games-empty">No games are live right now.</p>';
        for (const g of games) html += this.gameItemHtml(g, { active: g.id === this.games.gameId, hide, front, now });
        html += '</div>';
        this.container.innerHTML = html;
        this.restoreGamesFocus(focus);
        if (!this._gamesWired && this.container.addEventListener) {
            this._gamesWired = true;
            this.container.addEventListener('click', (ev) => {
                if (!this.games || !ev.target || !ev.target.closest) return;
                const row = ev.target.closest('[data-game-id]');
                if (!row) return;
                // Codex 4: the row may be drawn before an airing began or ended: check it now, not its drawn state
                const g = this.games.front.games.find(x => x && x.id === row.getAttribute('data-game-id'));
                if (g && !this.gameAiring(g)) {
                    UI.toast(`${g.title} isn’t on air on your channels now.`);
                    this.renderGames();
                    return;
                }
                this.playGame(row.getAttribute('data-game-id'));
            });
            // a badge whose logo does not load becomes its monogram disc, as on the Sport page
            this.container.addEventListener('error', (ev) => {
                const img = ev.target;
                if (!img || img.tagName !== 'IMG' || !img.classList?.contains('badge') || !img.closest?.('.live-games')) return;
                const disc = document.createElement('span');
                disc.className = `disc ${img.getAttribute('data-tone') || ''}`.trim(); disc.setAttribute('aria-hidden', 'true');
                disc.style.cssText = /** @type {any} */ (img).style.cssText;
                disc.textContent = img.getAttribute('data-mono') || '';
                /** @type {any} */ (img).replaceWith(disc);
            }, true);
        }
    },

    /** A games-list row chosen: its game's preferred channel (channels[0]), no picker; the list stays in games mode. */
    async playGame(id) {
        if (!this.games) return false;
        const g = this.games.front.games.find(x => x && x.id === id);
        const best = g && Array.isArray(g.channels) ? g.channels[0] : null;
        if (!best) { UI.toast('This game isn’t on your channels right now.'); return false; }
        // the list may be up to a minute old: its channel must still air the game now (the Sport page's Watch check,
        // on the server's clock), else nothing switches and the row goes
        if (SportView.action(g, this.gamesNow()) !== 'watch') {
            UI.toast(`${g.title} isn’t on air now.`);
            if (g.id !== this.games.gameId) { this.games.dropped.add(g.id); this.renderGames(); }
            return false;
        }
        const match = this.gameChannel(g);
        if (!match) { UI.toast('That channel isn’t in your channel list. Refresh the library and try again.'); return false; }
        this.closeDrawer(); // Codex r2: accepted: the phone drawer and its scrim close, as for a channel (app.js)
        await this.selectChannel({ sourceId: match.sourceId, channelId: match.id }, { game: g.id, channel: match });
        return true;
    },

    /** The phone channel drawer and its scrim, closed (a refused choice leaves them open). */
    closeDrawer() {
        if (typeof document === 'undefined' || !document.getElementById) return;
        document.getElementById('channel-sidebar')?.classList.remove('active');
        document.getElementById('channel-sidebar-overlay')?.classList.remove('active');
    },

    /** The server's now, moved on by the time since its answer came (as the Sport page's). */
    gamesNow() {
        const g = this.games;
        return g && Number.isFinite(g.front.now) ? g.front.now + Math.max(0, Date.now() - g.received) : Date.now();
    },

    /** Keyboard previous/next in games mode: the next game in the list, round the end. */
    stepGame(delta) {
        const games = this.liveGames();
        if (!games.length) return;
        const current = this.games.gameId || (this.games.requested && this.games.requested.id);
        const at = games.findIndex(g => g.id === current);
        // Codex r4: the next game in the order shown that can play now (the draw's and the click's check), wrapping at
        // most once; an unavailable neighbour is passed over
        const n = games.length, start = at < 0 ? (delta > 0 ? -1 : 0) : at, now = this.gamesNow();
        for (let k = 1; k <= n; k++) {
            const g = games[(((start + delta * k) % n) + n) % n];
            if (g.id !== current && this.gameAiring(g, now)) { this.playGame(g.id); return; }
        }
    },

    /** The scores and clocks move on: the front feed again every 60 s while games mode lasts and Live TV is shown. */
    scheduleGamesRefresh() {
        const g = this.games;
        if (!g) return;
        clearTimeout(g.timer);
        g.timer = setTimeout(async () => {
            if (this.games !== g) return;
            if (this._epgRefreshWanted !== false) {
                try {
                    const answer = await API.sports.front();
                    if (this.games === g && answer && Array.isArray(answer.games)) { g.front = answer; g.received = Date.now(); g.dropped.clear(); this.renderGames(); }
                } catch { /* the last answer stays */ }
            }
            this.scheduleGamesRefresh();
        }, 60000);
    }
};
Object.assign(ChannelList.prototype, ChannelListLiveGames);

/** @satisfies {ThisType<typeof ChannelList>} */
const ChannelListLiveGamesStatics = {
    /** What is kept of the game watched: who and what, never its scores, status or clock. */
    gameSnapshot(game) {
        return { id: game.id, title: game.title, league: game.league, sport: game.sport, session: game.session || null,
            followed: game.followed === true, competitors: (game.competitors || []).map(c => ({ name: c.name, logo: c.logo || null })),
            channels: (game.channels || []).map(c => ({ ...c })) };
    }
};
Object.assign(ChannelList, ChannelListLiveGamesStatics);
