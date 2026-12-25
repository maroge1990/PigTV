/**
 * The record window: its pages, its choices, saving and moving a recording.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** How long Record another day waits to learn which day is free. */
SportsPage.CHECK_MS = 5000;

Object.assign(SportsPage.prototype, {

    /** One window at a time (iOS: one page at a time); the open one is closed first. */
    closeWindow() {
        const w = this.window;
        this.window = null;
        if (w) { clearTimeout(w.timer); w.d.close(); }
    },

    /** A window: the pop-up (PopUp's heading; a sheet from the bottom on a phone), its content redrawn from `draw`, focus kept by data-key. */
    makeWindow({ kind, id, title, label, draw, opener, act }) {
        this.closeWindow();
        const d = UI.dialog.create({ title, className: 'popup popup-form',
            onClose: () => { if (this.window && this.window.d === d) { clearTimeout(this.window.timer); this.window = null; } } });
        if (label) { d.el.removeAttribute('aria-labelledby'); d.el.setAttribute('aria-label', label); }
        const w = { kind, id, d, timer: null }, heading = PopUp.heading(d), tooSoon = PopUp.careful(d);
        // `focus`: the control to focus after (#358: a page of the record window opened or left), else the one focused now
        w.redraw = (focus = null) => {
            const held = typeof document !== 'undefined' ? document.activeElement : null;
            // #576: the control last focused is kept while a save has it off and the focus has nowhere to be
            if (held && held !== document.body && d.el.contains?.(held)) w.key = held.getAttribute?.('data-key') || null;
            else if (held && held !== document.body) w.key = null;
            const key = focus || w.key;
            const { head, body, footer } = draw();
            heading(head);
            d.body.innerHTML = body;
            d.footer.replaceChildren(...(footer || []));
            if (w.st?.busy) d.body.setAttribute('aria-busy', 'true'); else d.body.removeAttribute('aria-busy');
            if (key) ExtraTime.refocus(d.el, key);
        };
        // Escape on a page of the window goes back to its main page, keeping what was chosen there (#576)
        d.el.addEventListener('cancel', (e) => {
            const from = w.st?.screen;
            if (!from || from === 'main') return;
            e.preventDefault();
            w.st.screen = 'main';
            w.redraw(`r:row:${from}`);
        });
        d.el.addEventListener('click', (e) => {
            const el = e.target?.closest?.('[data-act]');
            if (!el || !d.el.contains(el) || el.disabled || tooSoon(e)) return;
            act(el.getAttribute('data-act'), el, e);
        });
        this.window = w;
        w.redraw();
        d.open(opener || undefined);
        return w;
    },

    // ----- the record page (iOS RecordPage: More options…, Record in the details, Change recording) -----

    /**
     * #358: the usual Start early and Finish late (what the server applies when none is sent): Settings' padding, and for
     * a game ESPN follows (a card's game, a schedule naming its game) Finish late 0, ESPN's end.
     * Codex #358 (medium): a usual that is Settings' is null until this window's read of Settings has answered (never a
     * guess a press could count from); a failed read leaves it null.
     */
    recordUsual(st) {
        const d = st.defaults || {};
        const pre = Number.isInteger(d.defaultPreBufferMin) ? d.defaultPreBufferMin : null;
        const settingsPost = Number.isInteger(d.defaultPostBufferMin) ? d.defaultPostBufferMin : null;
        const game = !st.rec || Boolean(st.schedule && st.schedule.gameId);
        return { pre, post: game ? 0 : settingsPost };
    },

    /** #358: the Start early and Finish late shown: the person's (or the schedule's) value, else the usual (null: not known yet). */
    recordPad(st) {
        const u = this.recordUsual(st);
        return { pre: st.pre != null ? st.pre : u.pre, post: st.post != null ? st.post : u.post, usual: u };
    },

    /** #358: one minute more or less (`field` pre or post), within the server's ranges (0-60, 0-180); false when it can't. */
    stepPad(st, field, delta) {
        if (st.busy || SportsPage.padLocks(st)[field]) return false;
        const p = this.recordPad(st), next = ExtraTime.step(p, field, delta);
        if (next === null) return false;
        st[field] = next;
        SportsPage.dropUsual(st, p.usual, field);
        return true;
    },

    /**
     * The record window: Change recording of the schedule the card names, or (none, or `pick`: Record another day) Record with
     * its airing to choose; the choice then edits a schedule of that airing or makes one (recordNow).
     */
    openRecord(id, { channel = null, opener = null, pick = false } = {}) {
        const g = this.game(id), ev = g && SportView.event(g);
        // #573: a recording of a game with no matched channel any more is still changed, from its own schedule
        if (!g || SportView.terminal(g) || (!ev && (pick || !SportsPage.recordingOf(g)))) return undefined;
        const now = this.now();
        // #353: the card's `slots` when it has them (a Test's day two on day one's channel is a choice of its own)
        let airings = ev ? SportsPage.slotsOf(g).map(c => ({ c, key: SportsPage.channelKey(c), ...this.airing(g, c) })).filter(a => a.end > now) : [];
        if (!airings.length) {
            airings = [ev ? { c: ev.channel, key: SportsPage.channelKey(ev.channel), start: ev.start, end: ev.end }
                : { c: { name: 'The channel it was set on' }, key: null, start: g.start, end: g.end || g.start + 3 * 3600000 }];
        }
        const rec = pick ? null : SportsPage.recordingOf(g);
        // Opus review of #327: the chosen channel is never switched silently: one whose airing has ended by now leaves
        // the choice to the person
        const other = pick && SportsPage.recordingOf(g) ? airings.findIndex(a => !SportView.sameDay(a.start, ev.start)) : 0; // Record another day: that day
        const index = channel ? airings.findIndex(a => a.key === channel) : Math.max(0, other);
        const lost = index < 0 ? (g.channels || []).find(c => SportsPage.channelKey(c) === channel) : null;
        // #358: `screen` the window's page: main (the two rows), quality or extra (Extra time)
        const st = { g, airings, index, screen: 'main',
            pre: null, post: null, defaults: null, schedule: null, rec, loaded: !rec, gone: false, busy: false, want: channel, move: null,
            error: lost && !rec ? `${lost.name} isn’t showing the game any more. Choose a channel to record on.` : null,
            // #564: Record another day, before the schedules say which day is free: Record waits for them (or a choice)
            checking: Boolean(pick && SportsPage.recordingOf(g)) };
        const w = this.makeWindow({ kind: 'record', id, title: g.title, opener, label: `${rec ? 'Change recording of' : 'Record'} ${g.title}`,
            draw: () => this.recordMarkup(st), act: (name, el) => this.recordAct(name, el, st) });
        w.st = st;
        ExtraTime.listen(w.d.el, (field, delta) => {
            const moved = this.window === w && this.stepPad(st, field, delta);
            if (moved) w.redraw();
            return moved;
        });
        if (rec) this.loadSchedule(st, w);
        else if (pick && SportsPage.recordingOf(g)) this.chooseUnbooked(st, w);
        this.loadRecordDefaults(w, st);
        return w;
    },

    /**
     * Record another day: the airing opened on is one with no recording yet, by the schedules themselves (the card names
     * only one of them, whichever day it is, #576). Left alone once the person has chosen, and when the list cannot be read.
     */
    async chooseUnbooked(st, w) {
        const was = st.index;
        let rows;
        let timer;
        const late = new Promise((r) => { timer = setTimeout(r, SportsPage.CHECK_MS); }); // #564: Record never stays off
        try { rows = await Promise.race([API.recordings.getScheduled(), late]); } catch { /* not read: the day shown stays */ }
        clearTimeout(timer);
        st.checking = false;
        if (this.window !== w || st.busy) return;
        if (st.index === was && !st.chosen && Array.isArray(rows)) {
            const free = (a) => !this.scheduleForAiring(st.g, a, rows);
            if (!free(st.airings[was])) {
                st.index = st.airings.findIndex(free);
                if (st.index < 0) st.error = 'Every day shown is already set to record.';
            }
        } else if (!st.chosen && !Array.isArray(rows)) {
            // not known which day is set already: nothing is saved until one is chosen
            st.index = -1;
            st.error = 'Couldn’t check what is already set to record. Choose a channel to record on.';
        }
        w.redraw();
    },

    /**
     * #358: Settings' usual padding (any signed-in user may read it), for Extra time's starting values: read afresh each
     * time the window opens and kept on this window alone (Codex #358, medium; the Apple app since 370). Until it answers,
     * and after a failed read, the steppers that count from it are off and nothing of theirs is sent.
     */
    async loadRecordDefaults(w, st) {
        let s;
        try { s = await API.settings.get(); } catch { return; }
        if (!s || typeof s !== 'object') return;
        st.defaults = { defaultPreBufferMin: s.defaultPreBufferMin, defaultPostBufferMin: s.defaultPostBufferMin };
        if (this.window === w) w.redraw();
    },

    /** Change recording's schedule as `GET /recordings/scheduled` lists it: its padding and status (C-M since 0444). */
    async loadSchedule(st, w) {
        try {
            const rows = await API.recordings.getScheduled();
            const row = (Array.isArray(rows) ? rows : []).find(r => r && r.id === st.rec.id);
            if (!row || !['scheduled', 'waiting', 'recording'].includes(row.status)) st.gone = true;
            else {
                st.schedule = row;
                // the page shows the channel the schedule records, never another one (RecordPlan.bind)
                // #353 (Codex round 1, medium): on its channel AND its own guide slot (a Test's two days on one channel are
                // two airings); none of them: the schedule's own times
                const slotEnd = SportsPage.rowGuideEnd(st.g, row);
                // #353 (Codex sign-off): by guide bounds only: its channel and guide start first, then its guide slot
                // against each airing's guide interval (C-R `guideEnd`), never an end rolled on for Watch
                const timed = Number.isFinite(row.program_start) && Number.isFinite(slotEnd);
                const onIt = (x) => x.key && SportsPage.rowOnChannel(row, x.c);
                let at = timed ? st.airings.findIndex(x => onIt(x) && x.start === row.program_start) : -1;
                if (at < 0) at = st.airings.findIndex(x => onIt(x) && (!timed || (row.program_start < SportsPage.guideEndOf(x.c, x.end) && slotEnd > x.start)));
                if (at >= 0) st.index = at;
                else if (row.channel_name && Number.isFinite(row.program_start) && Number.isFinite(row.program_end)) {
                    st.airings = [...st.airings, { c: { name: row.channel_name }, key: null, start: row.program_start, end: row.program_end }];
                    st.index = st.airings.length - 1;
                }
                st.pre = Number.isFinite(row.pre_buffer_min) ? row.pre_buffer_min : null;
                st.post = Number.isFinite(row.post_buffer_min) ? row.post_buffer_min : null;
                // Opus review of #327: "Record on B" for a game set to record on A: Change recording of A, with a way to
                // move it to B (never a second recording; not while A records, which a move would stop)
                const target = st.want ? st.airings.find(x => x.key === st.want) : null;
                st.move = target && target !== st.airings[st.index] && row.status !== 'recording' ? target : null;
            }
            st.loaded = true;
        } catch (err) {
            st.error = UI.errorText(err, 'The recording could not be read. Close this and try again.');
        }
        if (this.window === w) w.redraw();
    },

    /**
     * #347: the active schedule that already records the chosen airing `a` ({ c, start, end }), or null. It must be active
     * and its guide slot (`program_start` to its first `program_end`) overlap the chosen airing; then it is this game's:
     * - a row naming a game (`gameId`): only this game's id (a row of another game never is, whatever its channel);
     * - the schedule the card names (C-R `recording`);
     * - an older row naming no game: on one of the game's channels, overlapping the game's own airing THERE too (a channel
     *   that carries the game hours later does not make another programme on it this game).
     * A schedule of another airing of the game (a Test's other day, an earlier showing) is not this one.
     */
    scheduleForAiring(g, a, rows) {
        if (!a) return null;
        const active = (r) => r && ['scheduled', 'waiting', 'recording'].includes(r.status);
        const named = SportsPage.recordingOf(this.game(g.id) || g);
        const slotEnd = (r) => SportsPage.rowGuideEnd(g, r);
        const overlaps = (r, w) => r.program_start < w.end && slotEnd(r) > w.start;
        // #353 (Codex): an overrunning channel's own guide end (C-R `guideEnd`), never the end rolled on for Watch
        const guide = (w, c) => (c && Number.isFinite(c.guideEnd) ? { start: w.start, end: c.guideEnd } : w);
        a = guide(a, a.c);
        const ours = (r) => {
            if (r.gameId) return r.gameId === g.id;
            if (named && r.id === named.id) return true;
            return SportsPage.slotsOf(g).some(c => SportsPage.rowOnChannel(r, c) && overlaps(r, guide(this.airing(g, c), c)));
        };
        return rows.find(r => active(r) && overlaps(r, a) && ours(r)) || null;
    },

    /**
     * #353 (D-72): a listed schedule of airing `a` whose cancel is under way (C-M `cancelling`), by guide bounds: one
     * naming this game, or naming none on one of the game's channels; null when there is none.
     */
    cancellingRow(g, a, rows) {
        const end = SportsPage.guideEndOf(a.c, a.end);
        const slotEnd = (r) => SportsPage.rowGuideEnd(g, r);
        // naming none (Codex sign-off 2): on its own channel, during the game's guide airing THERE (an unrelated programme
        // on a channel that shows the game at another time is not this game's)
        const during = (r, c) => { const w = this.airing(g, c); return r.program_start < SportsPage.guideEndOf(c, w.end) && slotEnd(r) > w.start; };
        return (rows || []).find(r => r && r.status === 'cancelling' && r.program_start < end && slotEnd(r) > a.start
            && (r.gameId ? r.gameId === g.id : SportsPage.slotsOf(g).some(c => SportsPage.rowOnChannel(r, c) && during(r, c)))) || null;
    },

    /**
     * The record window's content (no score: its heading is the game, its league, when, and whether it is set to record)
     * and its buttons (#358; the pop-up's look: Mark, 22 Dec 2026): the main page (two rows: Quality and Extra time), or
     * the page a row opens, with Back. Every game of a team is that team's own switch, in Settings › Sport (Q5).
     */
    recordMarkup(st) {
        const g = st.g, a = st.airings[st.index] || st.airings[0];
        const status = st.rec ? (st.schedule ? st.schedule.status : st.rec.status) : null;
        const set = !st.rec ? '' : st.gone ? 'Ended' : status === 'recording' ? 'Recording now' : status === 'waiting' ? 'Waiting to record' : 'Set to record';
        const head = this.popUpHead(g, [[SportView.label(g.league, this.labels), UI.dateTime(a.start)].filter(Boolean).join(' · '), set]);
        const page = st.screen === 'quality' ? this.recordQualityMarkup(st) : st.screen === 'extra' ? this.recordExtraMarkup(st) : this.recordMainMarkup(st, status);
        return { head, ...page };
    },

    recordMainMarkup(st, status) {
        const V = SportView, e = V.e, P = SportsPage, now = this.now(), g = st.g, changing = !!st.rec;
        const chosen = st.airings[st.index] || null, a = chosen || st.airings[0];
        let html = '';
        if (changing && st.move && !st.gone) {
            const on = (st.airings[st.index] && st.airings[st.index].c.name) || st.schedule.channel_name || '';
            html += `<p class="popup-note">${e(on ? `Set to record on ${on}.` : 'Set to record on another channel.')}</p>`
                + `<button type="button" class="popup-row" data-act="r-move" data-key="r:move"${st.busy ? ' disabled' : ''}><span class="popup-label">${e(`Record on ${st.move.c.name} instead`)}</span></button>`;
        }
        // one feed to record: nothing to choose; set to record: it records where it was set (Record on … instead)
        html += this.recordRow('quality', 'Quality', chosen ? P.feedWords(chosen.c) : 'Choose', !changing && (st.airings.length > 1 || !chosen));
        html += this.recordRow('extra', 'Extra time', ExtraTime.words(this.recordPad(st)), !changing || (st.loaded && !st.gone));
        if (!changing && a.start <= now) html += `<p class="popup-note">${e('It has started: only the rest of it is recorded.')}</p>`;
        if (changing && st.gone) html += `<p class="popup-note">${e(P.GONE)}</p>`;
        if (st.error) html += `<p class="popup-error" role="alert">${e(st.error)}</p>`;
        // The buttons: Record game (Cancelling…); set to record: Save changes once there are some, and
        // Cancel recording (Stop recording). Escape or a click outside leaves it as it was.
        if (changing) {
            if (st.gone) return { body: html, footer: [] };
            const cancel = P.footerButton(status === 'recording' ? 'Stop recording' : 'Cancel recording', 'btn btn-secondary is-danger', 'r-cancel',
                st.busy || (!st.schedule && status !== 'recording'));
            return { body: html, footer: P.change(st) ? [P.footerButton('Save changes', 'btn btn-primary', 'r-save', st.busy), cancel] : [cancel] };
        }
        // #353 (D-72): this airing's recording is being cancelled: a disabled "Cancelling…" in place of Record game
        // (Codex sign-off) from the card as the last refresh has it, never the one the window opened with
        // #347: or the server has refused it as still being cancelled (409 `cancelling`), until the schedule list says that
        // schedule's cancel has ended (recheckRefusal)
        const going = chosen && (P.refusedHere(st) || P.cancellingFor(this.game(g.id) || g, chosen));
        return { body: html, footer: [P.footerButton(going ? 'Cancelling…' : 'Record game', 'btn btn-primary', 'r-save', st.busy || !!going || !chosen || (st.checking && !st.chosen))] };
    },

    /** #358: a row of the main page: its name, its value, and › when it opens a page (`opens`). */
    recordRow(to, name, value, opens) {
        const e = SportView.e, inner = `<span class="popup-words"><span class="popup-label">${e(name)}</span></span><span class="popup-value pig-amount">${e(value)}</span>`;
        return opens
            ? `<button type="button" class="popup-row" data-act="r-screen" data-to="${to}" data-key="r:row:${to}">${inner}${PopUp.CHEVRON}</button>`
            : `<div class="popup-row">${inner}</div>`;
    },

    /**
     * The Quality page: every feed showing the game, best first, its quality and then its channel (S17), a tick on the
     * chosen one; the day and time only when the airings differ in time (a Test's two days, a later showing). Choosing
     * one returns to the main page.
     */
    recordQualityMarkup(st) {
        const V = SportView, e = V.e, first = st.airings[0];
        const timed = st.airings.some(x => x.start !== first.start || x.end !== first.end);
        const rows = V.feeds(st.airings.map(x => x.c)).map(({ c, q }) => {
            const i = st.airings.findIndex(x => x.c === c), x = st.airings[i], on = i === st.index;
            const sub = [c.name, timed ? UI.dateRange(x.start, x.end) : ''].filter(Boolean).join(' · ');
            return `<button type="button" class="popup-row" role="radio" aria-checked="${on}" data-act="r-on" data-index="${i}" data-key="r:on:${i}"><span class="popup-words">`
                + `<span class="popup-label">${e(V.qualityWords(q))}</span><span class="popup-sub pig-amount">${e(sub)}</span></span>${on ? '<span class="popup-tick" aria-hidden="true">✓</span>' : ''}</button>`;
        });
        return { body: `${PopUp.backHtml('Quality')}<div class="popup-group" role="radiogroup" aria-label="Quality">${rows.join('')}</div>`, footer: [] };
    },

    /** #358: the Extra time page: the two steppers, no words besides. Once it records Start early is "Started", with no − or +. */
    recordExtraMarkup(st) {
        const started = !!st.rec && !!st.schedule && st.schedule.status === 'recording';
        return { body: PopUp.backHtml('Extra time') + ExtraTime.html(this.recordPad(st), { locks: SportsPage.padLocks(st), started })
            + (st.error ? `<p class="popup-error" role="alert">${SportView.e(st.error)}</p>` : ''), footer: [] };
    },

    recordAct(name, el, st) {
        const w = this.window;
        if (st.busy) return undefined; // what is being sent is what is shown: nothing changes until its answer
        switch (name) {
            case 'r-on': st.chosen = true; st.index = Number(el.getAttribute('data-index')) || 0; st.error = null; st.screen = 'main'; return w?.redraw('r:row:quality');
            case 'r-screen': {
                const to = el.getAttribute('data-to'), from = st.screen;
                st.screen = to === 'quality' || to === 'extra' ? to : 'main';
                return w?.redraw(st.screen === 'main' ? `r:row:${from}` : 'r:back');
            }
            case 'r-cancel': return this.cancelRecording(st);
            case 'r-move': return this.moveRecording(st, w);
            case 'r-save': return this.saveRecord(st, w);
            default: return undefined;
        }
    },

    /**
     * #347 (Codex, 409 sign-off): a record window's `cancelling` refusal lasts until a fresh schedule list no longer lists
     * that schedule as cancelling (its cancel has ended), whatever the front page says (a schedule of another game at
     * that channel and start never reaches this card). A list that cannot be read changes nothing.
     */
    async recheckRefusal(w) {
        const st = w && w.st, refused = st && st.refused;
        if (!refused) return;
        let rows;
        try { rows = await API.recordings.getScheduled(); } catch { return; }
        if (st.refused !== refused || !Array.isArray(rows)) return;
        if (rows.some(r => r && r.id === refused.scheduleId && r.status === 'cancelling')) return;
        st.refused = null;
        // #400: nor does a card read while it was cancelling say so still (the next good refresh replaces the cards)
        for (const g of [st.g, this.game(st.g.id)]) {
            if (g?.recordingCancelling) g.recordingCancelling = g.recordingCancelling.filter(x => x.scheduleId !== refused.scheduleId);
        }
        if (st.error === SportsPage.CANCELLING) st.error = null;
        if (this.window === w) w.redraw();
    },

    /** Cancel recording: at once, with the 10 s Undo; the window closes first. Stopping one in progress asks first. */
    cancelRecording(st) {
        if (!st.rec || st.gone) return undefined;
        const status = (st.schedule || st.rec).status; // the window's own reading is the newer one
        if (status === 'recording') return this.stopRecording(st);
        const g = st.g, id = st.rec.id, recording = { scheduleId: id, status };
        this.closeWindow();
        // Opus review of #327: the card loses its recording at once and keeps it lost through refreshes until the cancel
        // is sent and a new answer has come; Undo puts it back. The cancel is sent once: when the notice ends, or first
        // by a new action on the game (settleCancels).
        const restore = () => {
            this.cancels.delete(id);
            const fresh = this.front && SportView.game(this.front, g.id);
            if (fresh && !fresh.recording) fresh.recording = recording;
            this.render();
            this.sessions?.draw();
        };
        const entry = { id, gameId: g.id, notice: null, sending: null };
        // The booking as it is at the press: the window's, or (from a menu, which has not read it) read now. Not one read after
        // the Undo: it may have moved to another channel or airing by then.
        let row = st.schedule || null;
        const known = row ? Promise.resolve() : API.recordings.getScheduled()
            .then((rows) => { row = (Array.isArray(rows) ? rows : []).find(r => r && r.id === id) || null; }).catch(() => {});
        entry.send = (ctl = {}) => {
            if (!entry.sending) {
                // #417: the cancel-only route, never the DELETE (which would remove a booking that failed or was missed
                // during the Undo, with its failed recordings and files). Nothing left to cancel (409 `ended`, 410) is
                // not an error: the page shows what the server holds now.
                const done = () => { Promise.resolve(this.refresh()).finally(() => this.cancels.delete(id)); };
                entry.sending = this.hasStarted(id, known, () => row, ctl).then((started) => {
                    if (ctl.withdrawn) { restore(); return undefined; } // recorded again meanwhile, on another page
                    if (started !== false) {
                        if (started) recording.status = 'recording';
                        restore();
                        UI.toast(started ? `${g.title} has started recording, so it was not cancelled.` : `The recording of ${g.title} could not be checked, so it was not cancelled.`);
                        return this.refresh();
                    }
                    const sent = API.recordings.cancelScheduled(id, { keepalive: true, booking: row });
                    ctl.dispatched?.(sent);
                    return sent.then(done, (err) => {
                        if (API.recordings.nothingToCancel(err)) return done();
                        restore();
                        const kept = API.recordings.notCancelled(err, g.title);
                        if (!kept) throw err;
                        UI.toast(kept);
                        return this.refresh();
                    });
                }).finally(() => ctl.dispatched?.());
            }
            return entry.sending;
        };
        this.cancels.set(id, entry);
        this.hideCancelled();
        this.render();
        this.sessions?.draw();
        entry.notice = UI.undoable(`Recording of ${g.title} cancelled.`, {
            undo: () => { if (!entry.sending) restore(); },
            failText: 'The recording could not be cancelled.', booking: () => row,
            commit: (ctl) => entry.send(ctl) });
        return undefined;
    },

    /**
     * Whether a booking whose cancel is about to be sent has begun in its 10 s Undo: then only Stop, which asks, ends it.
     * Asked again of the server; with the page going (`ctl`, UI.undoable's), or no answer, its start less its
     * lead-in having passed says so. Null: not known (its booking, `row()` once `known`, could not be read), so nothing is sent.
     */
    async hasStarted(id, known, row, ctl = {}) {
        ctl.hold?.();
        await Promise.race([known, ...(ctl.left ? [ctl.left] : [])]);
        if (!row()) return null;
        if (!(ctl.leaving ?? ctl.keepalive)) {
            const rows = await Promise.race([API.recordings.getScheduled().catch(() => null), ...(ctl.left ? [ctl.left.then(() => null)] : [])]);
            if (Array.isArray(rows)) return rows.some(r => r && r.id === id && r.status === 'recording');
        }
        // waiting for a connection: not begun, whenever it was to start; the server refuses the cancel if it has since
        if (row().status === 'waiting') return false;
        const start = Number(row().program_start) - (Number(row().pre_buffer_min) || 0) * 60000;
        return Number.isFinite(start) ? start <= Date.now() : null;
    },

    async stopRecording(st) {
        const { g, rec } = st;
        this.closeWindow();
        if (!await PopUp.askStop(g.title)) return;
        try {
            await API.recordings.cancelScheduled(rec.id);
        } catch (err) {
            if (API.recordings.nothingToCancel(err)) UI.toast(`${g.title} had already ended, so there was nothing to stop.`);
            else UI.toast(UI.errorText(err, 'The recording could not be stopped.'), { kind: 'error' });
        }
        await this.refresh();
    },

    /**
     * "Record on B instead": the schedule on A moves to B on the server (POST /recordings/scheduled/:id/move, #329), with
     * its game and padding, in one step; a refusal leaves A as it was and says why.
     */
    async moveRecording(st, w) {
        const to = st.move, from = st.schedule;
        if (!to || !from || st.busy) return;
        st.busy = true; st.error = null; w?.redraw();
        const was = (st.airings[st.index] && st.airings[st.index].c.name) || from.channel_name || 'the other channel';
        const c = to.c;
        try {
            // #329 (Codex round 1): one request, one transaction on the server: the schedule itself moves (its game, padding
            // and id kept), or nothing changes (already recording, finished, or the channel refused)
            // 1080 (#329, Codex round 2): with the channel's stable id, so a lineup sync since the page loaded moves it to
            // that channel wherever it is now listed, or refuses (409), never to whatever took its old position
            await API.recordings.moveScheduled(from.id, { sourceId: Number(c.sourceId), channelItemId: c.id,
                ...(c.stableId ? { stableId: String(c.stableId) } : {}), channelName: c.name, programStart: to.start, programEnd: to.end });
        } catch (err) {
            st.busy = false;
            const words = UI.errorText(err, `It couldn’t be set to record on ${c.name}.`);
            st.error = err && err.status === 409 ? words : `${words} It still records on ${was}.`;
            if (this.window === w) w.redraw(); else UI.toast(st.error, { kind: 'error' });
            return;
        }
        st.busy = false;
        if (this.window === w) this.closeWindow(); // #682: a move that works says nothing
        this.refresh();
    },

    /** The primary button: Save changes (PUT), or this game on the chosen channel. */
    async saveRecord(st, w) {
        if (st.busy) return;
        if (st.rec && (st.gone || !st.schedule || !SportsPage.change(st))) {
            if (st.gone || !st.schedule) { st.error = SportsPage.GONE; w?.redraw(); }
            return;
        }
        st.busy = true; st.error = null; w?.redraw();
        let toast = null;
        try { toast = await this.recordNow(st); }
        catch (err) {
            // #347 (C-M): refused as still being cancelled (begun after the press-time check): Cancelling… for that airing
            // #357: the airing the POST was sent for (the person may have chosen another while it was pending)
            if (err && err.status === 409 && err.code === 'cancelling') { st.refused = { ...(err.airing || SportsPage.airingId(st, st.index)), scheduleId: err.scheduleId ?? null }; st.error = SportsPage.CANCELLING; }
            else st.error = err && err.plain ? err.message : UI.errorText(err, (err && err.failText) || 'The recording could not be scheduled.');
        }
        st.busy = false;
        if (toast != null) {
            if (this.window === w) this.closeWindow();
            if (toast) UI.toast(toast);
            this.refresh();
        } else if (this.window === w) w.redraw();
        // Opus review of #327: the window was closed while it saved: its failure is still told
        else if (st.error) UI.toast(st.error, { kind: 'error' });
    },

    /** What the primary button does; answers the notice to show ('' for none: it worked), or null (the page says why); throws a failure. */
    async recordNow(st) {
        await this.settleCancels(st.g);
        const g = st.g, pad = { ...(st.pre != null ? { preBufferMin: st.pre } : {}), ...(st.post != null ? { postBufferMin: st.post } : {}) };
        const plain = (message) => Object.assign(new Error(message), { plain: true });
        const failing = (failText, run) => Promise.resolve().then(run).catch((err) => { if (err && !err.plain && !err.failText) err.failText = failText; throw err; });
        const rows = async (unreadText) => {
            try { const r = await API.recordings.getScheduled(); return Array.isArray(r) ? r : []; }
            catch { throw plain(unreadText); }
        };
        if (st.rec) {
            // Opus review of #327: read again at the press: it may have started recording (Start early then cannot
            // change: the server would answer 409) or gone since the page opened
            const row = (await rows('PigTV couldn’t read this recording again, so nothing was changed. Try again.'))
                .find(r => r && r.id === st.rec.id && ['scheduled', 'waiting', 'recording'].includes(r.status));
            if (!row) { st.gone = true; throw plain(SportsPage.GONE); }
            const wanted = SportsPage.change(st);
            st.schedule = row;
            if (row.status === 'recording') st.pre = Number.isFinite(row.pre_buffer_min) ? row.pre_buffer_min : null;
            const body = SportsPage.change(st);
            if (wanted && wanted.preBufferMin != null && row.status === 'recording') throw plain('It has started recording, so only Finish late can change now. Nothing was changed.');
            if (!body) return null;
            await failing('The recording could not be changed.', () => API.recordings.updateScheduled(st.rec.id, body));
            return ''; // #682: a plain success says nothing
        }
        // #347 (Codex sign-off, high): the chosen airing first; only a schedule of THAT airing is this recording
        const a = st.airings[st.index];
        if (!a) throw plain('Choose a channel to record on.');
        if (SportsPage.cancellingFor(this.game(g.id) || g, a)) throw plain(SportsPage.CANCELLING);
        await this.keepBooking(g, a.c, a);
        // Codex #327 (high): set to record meanwhile (another tab, person or rule)? Then the person's padding goes to that
        // recording (0662: never a second schedule); a list that cannot be read records nothing.
        const listed = await rows(SportsPage.UNCHECKED);
        // #353 (Codex sign-off; D-72): a cancel of this airing begun since the card was read waits too
        if (this.cancellingRow(g, a, listed)) throw plain(SportsPage.CANCELLING);
        const row = this.scheduleForAiring(g, a, listed);
        if (row) {
            const body = SportsPage.change({ schedule: row, pre: st.pre, post: st.post });
            if (body) await failing('The recording could not be changed.', () => API.recordings.updateScheduled(row.id, body));
            return body ? 'This game was already set to record, so your changes went to that recording.' : 'This game is already set to record.';
        }
        const c = a.c, sent = SportsPage.airingId(st, st.airings.indexOf(a));
        const made = await failing('The recording could not be scheduled.', () => API.recordings.schedule({ sourceId: Number(c.sourceId), channelItemId: c.id, ...(c.stableId ? { stableId: c.stableId } : {}),
            channelName: c.name, title: g.title, programStart: a.start, programEnd: a.end, ...pad, gameId: g.id })
            .catch((err) => { if (err && typeof err === 'object') err.airing = sent; throw err; }));
        const already = SportsPage.already(made);
        if (already) return already;
        const clash = Array.isArray(made?.conflictsWith) && made.conflictsWith.length;
        return clash ? `Set to record on ${c.name}. ${SportsPage.clashes(clash)}` : '';
    }
});

Object.assign(SportsPage, {
    /** #358: what may change: Start early not once it records (C-M since 0444), neither for a schedule gone or not read. */
    padLocks(st) {
        if (!st.rec) return { pre: false, post: false };
        const off = !st.schedule || st.gone;
        return { pre: off || st.schedule.status === 'recording', post: off };
    },

    /**
     * Codex #358 (medium): a new recording keeps no change that equals the usual (back to it with + then −): it is
     * left unsent, so the server applies its own usual, never a copy of it.
     */
    dropUsual(st, usual, field) {
        if (st.rec) return;
        if (st[field] != null && st[field] === usual[field]) st[field] = null;
    },

    /** What Save changes sends (RecordPlan.change): only what changed, Start early not once it records; null when nothing has. */
    change(st) {
        const row = st.schedule;
        if (!row) return null;
        const body = {};
        if (row.status !== 'recording' && st.pre != null && st.pre !== row.pre_buffer_min) body.preBufferMin = st.pre;
        if (st.post != null && st.post !== row.post_buffer_min) body.postBufferMin = st.post;
        return Object.keys(body).length ? body : null;
    }
});

/** A feed to record, as the Quality row names it: its quality, or its channel's name when nothing says what it is. */
SportsPage.feedWords = (c) => { const q = SportView.qualityOf(c); return q.label ? SportView.qualityWords(q) : c.name; };
/** A record window button (its footer). */
SportsPage.footerButton = (text, cls, name, disabled = false) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.textContent = text; b.setAttribute('data-act', name); b.setAttribute('data-key', `r:${name}`);
    if (disabled) b.disabled = true;
    return b;
};
