/**
 * What a game is set to record: its bookings, its team's rule, and which airing is which.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(SportsPage.prototype, {
    /** Record this game: its best channel's airing, padded as usual, stopping when the game ends (gameId). */
    async record(id) {
        this.closeMenu();
        const g = this.game(id), ev = g && SportView.event(g);
        if (!ev || SportView.terminal(g)) return;
        if (SportsPage.cancellingFor(g, ev)) { UI.toast(SportsPage.CANCELLING); return; } // #353 (D-72)
        await this.settleCancels(g);
        await this.keepBooking(g, ev.channel, ev);
        // #353 (D-72): a cancel of this airing begun since the card was read waits too (the list read at the press, as
        // More options does); a list that cannot be read records nothing
        let listed;
        try { listed = await API.recordings.getScheduled(); } catch { UI.toast(SportsPage.UNCHECKED, { kind: 'error' }); return; }
        if (this.cancellingRow(g, { c: ev.channel, start: ev.start, end: ev.end }, Array.isArray(listed) ? listed : [])) { UI.toast(SportsPage.CANCELLING); return; }
        try {
            const c = ev.channel;
            const made = await API.recordings.schedule({ sourceId: Number(c.sourceId), channelItemId: c.id, ...(c.stableId ? { stableId: c.stableId } : {}), channelName: c.name,
                title: g.title, programStart: ev.start, programEnd: ev.end, ...(SportsPage.gameIdOf(g) ? { gameId: SportsPage.gameIdOf(g) } : {}) });
            const clash = Array.isArray(made?.conflictsWith) && made.conflictsWith.length;
            UI.toast(SportsPage.already(made) || (clash ? `Set to record. It clashes with ${made.conflictsWith.map(x => x.title || x).join(', ')}.` : `Set to record: ${g.title}.`));
            this.refresh();
        } catch (err) {
            // #347 (C-M): refused as still being cancelled: said so, and the card's next answer shows Cancelling…
            if (err && err.status === 409 && err.code === 'cancelling') { UI.toast(SportsPage.CANCELLING); this.refresh(); return; }
            UI.toast(UI.errorText(err, 'The recording could not be scheduled.'), { kind: 'error' });
        }
    },

    /** A cancel of this airing still waiting for its Undo on another page is undone: recording it again says as much. */
    keepBooking(g, c, { start, end }) {
        return UI.keepBooking({ sourceId: c.sourceId, channelItemId: c.id, stableId: c.stableId, programStart: start, programEnd: end, gameId: SportsPage.gameIdOf(g) });
    },

    /** The followed team "Record every <team> game" is for: the follow the game is for, else its followed side. */
    teamFor(g) {
        if (!g || g.synthetic || !this.front || !Array.isArray(g.competitors) || g.competitors.length !== 2) return null;
        // #323 review: only the game's own sport's follows (an NFL "Giants" is not the AFL's GWS Giants), and the rule's
        // sport is the game's
        const sport = SportView.sportOf(g.league, null, this.front);
        const follows = (this.front.follows || []).filter(f => (f.sport || SportView.sportOf(f.league, null, this.front)) === sport);
        const same = (a, b) => { const x = String(a || '').toLowerCase(), y = String(b || '').toLowerCase(); return x === y || x.endsWith(` ${y}`) || y.endsWith(` ${x}`); };
        const own = follows.find(f => f.gameId === g.id && g.competitors.some(c => same(c.name, f.name)));
        // the server's followedSides are its own match within the game's sport; a name decides only within it
        const side = own ? null : SportView.followedSide(g, follows.map(f => f.name));
        const f = own || (side != null ? follows.find(x => same(x.name, g.competitors[side].name)) : null);
        if (!f) return null;
        return { name: f.name, sport };
    },

    // ---------- what the menu's items do ----------

    /** Record every <team> game: a household rule (C-M `team`), the team's games from the fixture, never a replay. */
    async recordEvery(id) {
        this.closeMenu(true);
        const g = this.game(id), team = this.teamFor(g);
        if (!team) return;
        try {
            await API.recordings.addRule({ kind: 'team', match: team.name, sport: team.sport });
            UI.toast(`Recording every ${team.name} game.`);
            this.refresh();
        } catch (err) { UI.toast(UI.errorText(err, `Every ${team.name} game could not be set to record.`), { kind: 'error' }); }
    },

    /** #234: record a game once the TV Guide lists it (C-M `game`), or stop waiting for it. */
    async recordListed(id, cancel = false) {
        this.closeMenu(true);
        const g = this.game(id);
        if (!g) return;
        try {
            if (cancel) { await API.recordings.deleteRule(g.recordWhenListed.ruleId); UI.toast(`${g.title} won’t be recorded.`); }
            else { await API.recordings.addRule({ kind: 'game', gameId: g.id }); UI.toast(`${g.title} records when the TV Guide lists it.`); }
            this.refresh();
            this.loadWaiting();
        } catch (err) { UI.toast(UI.errorText(err, 'The recording could not be changed.'), { kind: 'error' }); }
    },

    /** A channel's own airing of the game (C-R #20), else the game's on its best channel. */
    airing(g, c) {
        const ev = SportView.event(g);
        return { start: Number.isFinite(c.start) ? c.start : ev.start, end: Number.isFinite(c.end) ? c.end : ev.end };
    },

    /**
     * A league's catalogue sport, whether or not anyone follows it (Codex #327: a league page's fixture): the catalogue
     * (/api/sports/catalog), else the front page's `sports[]`, else the Sport page the league is shown on.
     */
    sportOfLeague(league) {
        if (!league) return null;
        const own = this.leagueSports && Object.hasOwn(this.leagueSports, league) ? this.leagueSports[league] : null;
        if (own) return own;
        const followed = ((this.front && this.front.sports) || []).find(s => s.league === league)?.sport;
        if (followed) return followed;
        const { sport } = this.route;
        return sport && (this.route.league === league || this.shownLeague() === league) ? sport : null;
    },

    /** A team choice's sport: the follow's, else its league's; null when it cannot be told (the choice is then off). */
    teamSport(w, g) { return w.sport || this.sportOfLeague(g.league); }
});

Object.assign(SportsPage, {
    /**
     * #345: this game's recording (recordings[].gameId = the card's id), in this order: a whole completed one (not partial:
     * the longest, then the earliest start); else one still recording that can be watched from its start (watch_live);
     * else a partial completed one (the longest, then the earliest start).
     */
    recordingFor(rows, g) {
        const id = SportsPage.gameIdOf(g);
        if (!id || !Array.isArray(rows)) return null;
        const mine = rows.filter(r => r && r.gameId === id);
        const best = (list) => list.slice().sort((a, b) => (b.duration_sec || 0) - (a.duration_sec || 0) || (a.started_at || 0) - (b.started_at || 0))[0] || null;
        const done = mine.filter(r => r.status === 'completed');
        return best(done.filter(r => !r.is_partial))
            || mine.find(r => r.status === 'recording' && r.watch_live === true)
            || best(done) || null;
    },

    /**
     * Whether a `recordings/scheduled` row records on channel `c` (ARCHITECTURE › Channel identity): a row with a stable
     * id matches only that stable id, never its stored pos_N (a playlist reorder moves positions); a row without one
     * matches by position.
     */
    rowOnChannel(r, c) {
        if (!r || !c || Number(r.source_id) !== Number(c.sourceId)) return false;
        if (r.channel_stable_id) return !!c.stableId && String(c.stableId) === String(r.channel_stable_id);
        return String(c.id) === String(r.channel_item_id);
    },

    /** "Today", "Tomorrow", "Yesterday", else "Saturday 21 November" (DetailText.day). */
    day(ms, now) {
        const at = new Date(ms).toDateString(), d = (n) => { const x = new Date(now); x.setDate(x.getDate() + n); return x.toDateString(); };
        if (at === d(0)) return 'Today';
        if (at === d(1)) return 'Tomorrow';
        if (at === d(-1)) return 'Yesterday';
        return SportView.headerDate(ms);
    },

    /** "12 min", "1 h 5 min", "2 h", rounded up (SportRows.span). */
    span(ms) {
        const minutes = Math.max(1, Math.ceil(ms / 60000));
        if (minutes < 60) return `${minutes} min`;
        return minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes / 60} h`;
    },

    range(a) { return `${UI.clock(a.start)} – ${UI.clock(a.end)}`; },

    /** The status word of a schedule's status (ScheduledRecording.statusWord). */
    statusWord(status) { return status === 'recording' ? 'Recording now' : status === 'waiting' ? 'Waiting to record' : 'Recording scheduled'; },

    /**
     * #353 (D-72): the card's schedule of airing `a` ({ start, end }) whose cancel is under way (C-R `recordingCancelling`,
     * here or from another tab or client), or null: Record of that airing waits until it has finished.
     */
    cancellingFor(g, a) {
        const list = g && Array.isArray(g.recordingCancelling) ? g.recordingCancelling : [];
        if (!a) return null;
        // by guide bounds (Codex sign-off): the airing's guide end (C-R `guideEnd`), never its end rolled on for Watch
        const end = SportsPage.guideEndOf(a.c || a.channel, a.end);
        return list.find(x => x && Number.isFinite(x.start) && Number.isFinite(x.end) && x.start < end && x.end > a.start) || null;
    },

    /**
     * #353: which schedule is an airing's goes by its guide airing; `end` (rolled on for Watch while it overruns) is only
     * how long to capture. A channel's guide end: C-R `guideEnd` when sent, else `end`.
     */
    guideEndOf(c, end) { return c && Number.isFinite(c.guideEnd) ? c.guideEnd : end; },

    /**
     * #353 (Codex split review, high): the guide end of schedule row `r`'s airing, as the server's card does
     * (sportFront.rowGuideEnd): bound to its own slot first (one of the card's channels or slots on its channel starting at
     * its `program_start`: that airing's guide end, C-R `guideEnd` while it overruns), whatever end the row stored (a
     * schedule made while the game overran stores the rolled end). Bound to none: `program_end_original`, else `program_end`.
     */
    rowGuideEnd(g, r) {
        const own = SportsPage.slotsOf(g).find(c => SportsPage.rowOnChannel(r, c) && Number.isFinite(c.start) && c.start === r.program_start);
        const end = own ? SportsPage.guideEndOf(own, own.end) : null;
        if (Number.isFinite(end) && end > r.program_start) return end;
        return Number.isFinite(r.program_end_original) ? r.program_end_original : r.program_end;
    },

    /** #353: a card's channel-and-airing choices: C-R `slots` when sent, else its `channels`. */
    slotsOf(g) { return (g && Array.isArray(g.slots) && g.slots.length ? g.slots : g && g.channels) || []; },

    /** The game's recording as C-R tells it: its schedule id and status, or null. */
    recordingOf(g) {
        const r = g && g.recording;
        if (!r || r.scheduleId == null || !r.status) return null;
        return { id: r.scheduleId, status: r.status, word: SportsPage.statusWord(r.status) };
    }
});

/** #357: an airing of a record window by its place and its channel and start, as a `cancelling` refusal names it. */
SportsPage.airingId = (st, index) => { const a = st.airings[index]; return { index, key: a ? a.key : null, start: a ? a.start : null }; };
/** #347/#357: the airing chosen is the one the server refused as still being cancelled. */
SportsPage.refusedHere = (st) => {
    const r = st.refused, a = st.airings[st.index];
    return !!(r && a && r.index === st.index && r.key === a.key && r.start === a.start);
};
/** #329: the words for a schedule answer that found the game already set to record (`alreadyScheduled`), else null. */
SportsPage.already = (made) => (made && made.alreadyScheduled
    ? (made.channel_name ? `Already set to record on ${made.channel_name}.` : 'Already set to record.') : null);
SportsPage.UNCHECKED = 'PigTV couldn’t check whether this game is already set to record, so nothing was recorded. Try again.';
SportsPage.CANCELLING = 'A recording of this is being cancelled. You can record it again once that has finished.';
SportsPage.GONE = 'This recording has finished or no longer exists, so it cannot be changed.';
