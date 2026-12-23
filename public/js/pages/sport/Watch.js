/**
 * Watch, a game's recording, and the channel and quality pickers.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(SportsPage.prototype, {

    /** Play this game's recording in the Recordings player (from its start while it still records, never offering Go to live: the live edge of a finished game shows the result); nothing when there is none. */
    async playRecordingOf(g) {
        const token = this.lookup;
        let rows;
        try { rows = await API.recordings.getAll(); } catch (err) {
            if (token === this.lookup) UI.toast('The recordings could not be loaded.', { kind: 'error' });
            return undefined;
        }
        if (token !== this.lookup) return undefined; // an older answer never plays over a newer press
        const rec = SportsPage.recordingFor(rows, g);
        const recordings = this.app && this.app.pages && this.app.pages.recordings;
        if (!rec) {
            const over = { finished: 'has finished', cancelled: 'was cancelled', postponed: 'was postponed' }[g.status];
            UI.toast(over ? `${g.title} ${over}.` : 'This game isn’t on your channels right now.');
            return undefined;
        }
        if (!recordings || typeof recordings.play !== 'function') return undefined;
        return recordings.play(rec.id, { row: rec, ...(rec.status === 'recording' ? { watch: true, noLive: true } : {}) });
    },

    /** Play the game's best channel, found again in the channel list by its identity (never a stored position). */
    async watch(id, channelKey = null) {
        this.lookup++; // #345: a finished card's recording lookup still on its way never opens over a live watch
        const g = this.game(id), ev = g && SportView.event(g);
        // a chosen channel is judged on its own airing (#327: a details row), the best channel on the game's action; a
        // result or a next round plays nothing on any channel (Opus review of #327: the same check on both paths)
        const over = !ev || SportView.terminal(g) || SportView.isNextRound(g);
        if (over || (!channelKey && SportView.action(g, this.now()) !== 'watch')) { UI.toast('This game isn’t on your channels right now.'); return; }
        const key = (c) => `${c.sourceId}:${c.stableId || c.id}`;
        // "Watch on…": the chosen channel, while it still shows the game now
        const chosen = channelKey ? this.channelsOnAir(g).find(c => key(c) === channelKey) : ev.channel;
        if (!chosen) { UI.toast('That channel isn’t showing the game now.'); return; }
        try {
            const cl = this.app.channelList;
            // the player opens at once; closed, or opened for something else, while the channels load: nothing starts
            if (!await this.app.openPlayer(async () => { await cl.loadSources(); await cl.loadChannels(); })) return;
            const match = cl.channels.find(c => key(c) === key(chosen));
            if (!match) { this.app.leavePlayer(); UI.toast('That channel isn’t in your channel list. Refresh the library and try again.'); return; }
            // #334 (D-67): played from Sport, the player's list is the live games, until a channel is
            // chosen elsewhere; scores as this page shows them (hidden unless the account's choice was read as shown)
            if (cl.startGames) cl.startGames({ gameId: g.id, front: this.front, prefs: { known: this.prefs.known && this.mayShow, spoilerFree: this.prefs.spoilerFree }, received: this.received });
            await cl.selectChannel({ sourceId: match.sourceId, channelId: match.id }, { game: g.id });
        } catch (err) {
            console.warn('Sport: watch failed', err && err.message);
            UI.toast('The game could not be played. Try again.', { kind: 'error' });
        }
    },

    /** The channels airing a game now (its own times), for "Watch on…". */
    channelsOnAir(g) {
        const now = this.now();
        if (!SportView.event(g)) return [];
        // each on its own airing; a channel without times on the game's (never "always on air": Opus review of #327)
        return (g.channels || []).filter(c => { const a = this.airing(g, c); return a.start <= now && now < a.end; });
    },

    /**
     * D-65: a picker row's quality chips, best first: a button with `attrs(chip)` (its action), or a plain badge when
     * that quality has nothing to do. Wide: shown; narrow (iPhone layout): hidden until the row is touched and held.
     */
    chipsHtml(row, attrs, chosen = null, days = false) {
        const V = SportView;
        // a chip on another airing than the row's (its best copy's) says when it starts; `days` (#353, the record
        // picker's row on several airings): every chip says its day and time
        const lead = row.chips[0];
        const chips = row.chips.map(chip => {
            const a = attrs(chip), on = !!chosen && chip.channels.includes(chosen);
            const note = days && chip.start !== null ? SportsPage.dayTime(chip.start)
                : chip !== lead && chip.start !== null && chip.start !== lead.start ? UI.clock(chip.start) : '';
            return a ? V.qualityBadge(chip.q, { tag: 'button', cls: `qchip${on ? ' on' : ''}`, note, attrs: `${a}${chosen ? ` aria-pressed="${on}"` : ''}` }) : V.qualityBadge(chip.q, { note });
        }).join('');
        const shown = !this.phone || this.held === row.key;
        return `<span class="qchips" role="group" aria-label="${V.e(`${row.name}: qualities`)}"${shown ? '' : ' hidden'}>${chips}</span>`;
    },

    /** A row with chips: its best badge only where the chips are not shown (a closed row on a phone), else nothing. */
    bestBadge(row, q) {
        if (!this.phone) return '';
        return SportView.qualityBadge(q, { cls: 'qbest', attrs: this.held === row.key ? ' hidden' : '' });
    },

    /** Every chip row under `root` keeps its fade right: now, and when its size changes (shown, the window resized). */
    watchChips(root) {
        if (!root || !root.querySelectorAll) return;
        if (!this._chipSizes && typeof ResizeObserver !== 'undefined') this._chipSizes = new ResizeObserver(list => list.forEach(x => SportsPage.fadeEdges(x.target)));
        for (const el of root.querySelectorAll('.qchips')) { SportsPage.fadeEdges(el); this._chipSizes?.observe(el); }
    },

    /**
     * D-65 (iPhone): touch and hold a picker row (`data-hold`) opens its chips in place (another hold closes them); the
     * click that ends a hold does nothing. A right-click (a long press in most phone browsers) does the same.
     */
    holdRows(root) {
        if (!root || root.dataset?.holdRows) return;
        if (root.dataset) root.dataset.holdRows = '1';
        let timer = null, at = null, heldAt = 0;
        const toggle = (row) => {
            const k = row.getAttribute('data-hold');
            this.held = this.held === k ? null : k;
            heldAt = Date.now();
            for (const r of root.querySelectorAll('[data-hold]')) {
                const open = r.getAttribute('data-hold') === this.held, chips = r.querySelector('.qchips');
                if (chips) { chips.hidden = !open; if (open) SportsPage.fadeEdges(chips); }
                for (const b of r.querySelectorAll('.qbest')) b.hidden = open; // the open row's chips show its best
            }
        };
        const cancel = () => { clearTimeout(timer); timer = null; };
        root.addEventListener('pointerdown', (e) => {
            const row = e.target?.closest?.('[data-hold]');
            cancel();
            if (!row || e.target?.closest?.('.qchip')) return;
            at = { x: e.clientX || 0, y: e.clientY || 0 };
            timer = setTimeout(() => { timer = null; toggle(row); }, SportsPage.HOLD_MS);
        });
        root.addEventListener('pointermove', (e) => { if (timer && at && Math.hypot((e.clientX || 0) - at.x, (e.clientY || 0) - at.y) > 10) cancel(); });
        root.addEventListener('pointerup', cancel);
        root.addEventListener('scroll', (e) => { if (e.target?.classList?.contains?.('qchips')) SportsPage.fadeEdges(e.target); }, true);
        root.addEventListener('pointercancel', cancel);
        root.addEventListener('contextmenu', (e) => {
            const row = e.target?.closest?.('[data-hold]');
            if (!row) return;
            e.preventDefault();
            cancel();
            if (Date.now() - heldAt > SportsPage.HOLD_MS) toggle(row);
        });
        root.addEventListener('click', (e) => {
            if (Date.now() - heldAt < SportsPage.HOLD_MS && e.target?.closest?.('[data-hold]') && !e.target?.closest?.('.qchip')) { e.stopImmediatePropagation?.(); e.preventDefault?.(); }
        }, true);
    }
});

Object.assign(SportsPage, {
    HOLD_MS: 500, // D-65: touch and hold, as iOS's long press


    // ---------- iOS's windows (#327): the game's details (SportEventDetails) and the record page (RecordPage) ----------

    /** A channel's identity in the channel list (never a stored position). */
    channelKey(c) { return `${c.sourceId}:${c.stableId || c.id}`; },

    /** "4K at 50 fps", "1080", "HD (not measured)": a chip's quality for a screen reader. */
    qualityWords(q) { return `${q.label || 'unknown quality'}${q.fps ? ` at ${q.fps} fps` : ''}${q.measured ? '' : ' (not measured)'}`; },

    /** A chip's quality for a screen reader, with its start when its airing is not the row's (`days`: every chip's day and time). */
    chipWords(row, chip, days = false) {
        const lead = row.chips[0];
        if (days && chip.start !== null) return `${SportsPage.qualityWords(chip.q)}, starting ${SportsPage.dayTime(chip.start)}`;
        return `${SportsPage.qualityWords(chip.q)}${chip !== lead && chip.start !== null && chip.start !== lead.start ? `, starting ${UI.clock(chip.start)}` : ''}`;
    },

    /** #353: "Sat 7:30 pm": the app's short weekday (UI.date's) and the clock. */
    dayTime(ms) { return `${UI.date(ms).split(' ')[0]} ${UI.clock(ms)}`; },

    /** #353: a row whose chips are on more than one airing (a Test's two days on one channel). */
    severalAirings(row) { return new Set(row.chips.map(c => c.start).filter(x => x !== null)).size > 1; },

    /** D-65: a chip row wider than its box fades at the edge(s) it overflows, the cue that it scrolls; none when it fits. */
    fadeEdges(el) {
        if (!el || !el.classList) return;
        const max = (Number(el.scrollWidth) || 0) - (Number(el.clientWidth) || 0), at = Number(el.scrollLeft) || 0;
        el.classList.toggle('fade-l', max > 1 && at > 1);
        el.classList.toggle('fade-r', max > 1 && at < max - 1);
    }
});
