/**
 * The record window: its pages, its choices, saving and moving a recording.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(SportsPage.prototype, {
    /** The element a window gives focus back to: the menu's card when it came from the menu, else the pressed control. */
    openerFor(el) {
        const a = this.menu ? this.anchorFor(this.menu) : null;
        return a || (el && el.isConnected !== false ? el : null);
    },

    /** One window at a time (iOS: one page at a time); the open one is closed first. */
    closeWindow() {
        const w = this.window;
        this.window = null;
        if (w) { clearTimeout(w.timer); w.d.close(); }
    },

    /** A window: a dialog (a sheet from the bottom on a phone), its content redrawn from `draw`, focus kept by data-key. */
    makeWindow({ kind, id, title, label, draw, opener, act }) {
        this.closeWindow();
        const d = UI.dialog.create({ title, className: 'sp-dialog sp-window',
            onClose: () => { if (this.window && this.window.d === d) { clearTimeout(this.window.timer); this.window = null; } } });
        if (label) { d.el.removeAttribute('aria-labelledby'); d.el.setAttribute('aria-label', label); }
        const w = { kind, id, d, timer: null };
        // `focus`: the control to focus after (#358: a page of the record window opened or left), else the one focused now
        w.redraw = (focus = null) => {
            const key = focus || (typeof document !== 'undefined' && d.el.contains?.(document.activeElement) ? document.activeElement?.getAttribute?.('data-key') : null);
            const { body, footer } = draw();
            d.body.innerHTML = `<div class="sp sp-win">${body}</div>`;
            d.footer.replaceChildren(...(footer || []));
            this.watchChips(d.body);
            if (key) [...(d.el.querySelectorAll?.('[data-key]') || [])].find(n => n.getAttribute('data-key') === key)?.focus?.({ preventScroll: true });
        };
        d.el.addEventListener('click', (e) => {
            const el = e.target?.closest?.('[data-act]');
            if (!el || !d.el.contains(el) || el.disabled) return;
            act(el.getAttribute('data-act'), el, e);
        });
        // a logo that does not load becomes its monogram disc, as on the page
        d.el.addEventListener('error', (e) => this.badgeFallback(e), true);
        this.held = null;
        this.holdRows(d.el);
        this.window = w;
        w.redraw();
        d.open(opener || undefined);
        return w;
    },

    // ----- the record page (iOS RecordPage: More options…, Record in the details, Change recording) -----

    /**
     * #358: the usual Start early and Finish late (what the server applies when none is sent): Settings' padding, and for
     * a game ESPN follows (a card's game, a team rule's games, a schedule naming its game) Finish late 0, ESPN's end.
     * Codex #358 (medium): a usual that is Settings' is null until this window's read of Settings has answered (never a
     * guess a press could count from); a failed read leaves it null.
     */
    recordUsual(st) {
        const d = st.defaults || {};
        const pre = Number.isInteger(d.defaultPreBufferMin) ? d.defaultPreBufferMin : null;
        const settingsPost = Number.isInteger(d.defaultPostBufferMin) ? d.defaultPostBufferMin : null;
        let game;
        if (st.rec) game = Boolean(st.schedule && st.schedule.gameId);
        else {
            const what = st.whats[st.what] || { kind: 'this' };
            game = what.kind === 'team' || (what.kind === 'this' && Boolean(SportsPage.gameIdOf(st.g)));
        }
        return { pre, post: game ? 0 : settingsPost };
    },

    /** #358: the Start early and Finish late shown: the person's (or the schedule's) value, else the usual (null: not known yet). */
    recordPad(st) {
        const u = this.recordUsual(st);
        return { pre: st.pre != null ? st.pre : u.pre, post: st.post != null ? st.post : u.post, usual: u };
    },

    /** #358: the Extra time row's value: "Usual" while both are the usual, else "2 min early, 8 min late". */
    extraWords(st) {
        const p = this.recordPad(st);
        if (p.pre === p.usual.pre && p.post === p.usual.post) return 'Usual';
        // a usual not known yet (Settings unread) is left untouched: only the other is named
        if (p.pre == null) return `${p.post} min late`;
        if (p.post == null) return `${p.pre} min early`;
        return `${p.pre} min early, ${p.post} min late`;
    },

    /** #358: one minute more or less (`field` pre or post), within the server's ranges (0-60, 0-180); false when it can't. */
    stepPad(st, field, delta) {
        if (SportsPage.padLocks(st)[field]) return false;
        const p = this.recordPad(st), max = field === 'pre' ? SportsPage.MAX_PRE : SportsPage.MAX_POST;
        // Codex #358 (medium): nothing to count from until Settings has answered
        if (p[field] == null) return false;
        const next = Math.min(max, Math.max(0, p[field] + delta));
        if (next === p[field]) return false;
        st[field] = next;
        SportsPage.dropUsual(st, p.usual);
        return true;
    },

    /** The What choices (RecordPlan.whats): this game; every game of the followed team, else of each side; every game of its league. */
    recordWhats(g) {
        const out = [{ kind: 'this' }];
        const team = this.teamFor(g);
        const names = team ? [team.name] : Array.isArray(g.competitors) && g.competitors.length === 2 ? g.competitors.map(c => c && c.name).filter(Boolean) : [];
        // the sport is resolved when drawn and when saved (the catalogue may come after the page opened)
        for (const name of names) out.push({ kind: 'team', name, sport: team ? team.sport : null });
        const league = String(g.league || '').trim();
        if (league && league.toLowerCase() !== 'sport') out.push({ kind: 'league', league });
        return out;
    },

    /** #358: a What choice's words (the date is the header's alone). */
    whatLabel(w, st) {
        if (w.kind === 'this') return 'This game';
        if (w.kind === 'team') return `Every ${w.name} game`;
        const name = SportView.label(w.league, this.labels);
        return (st.g.competitors || []).length === 2 ? `Every ${name} game` : `Everything in ${name}`;
    },

    /**
     * The record page for a game, on `channel` (a details row's Record) or its best channel. A game already set to record
     * (C-R `recording`) opens as Change recording on that schedule (0662: its padding is changed with PUT, never a second
     * schedule), whichever channel was asked for.
     */
    /**
     * The record window: Change recording of the schedule the card names, or (none, or `pick`: More options) Record with
     * its airing to choose; the choice then edits a schedule of that airing or makes one (recordNow).
     */
    openRecord(id, { channel = null, opener = null, pick = false } = {}) {
        const g = this.game(id), ev = g && SportView.event(g);
        if (!ev || SportView.terminal(g)) return undefined;
        opener = opener || this.openerFor(null);
        this.closeMenu();
        const now = this.now();
        // #353: the card's `slots` when it has them (a Test's day two on day one's channel is a choice of its own)
        let airings = SportsPage.slotsOf(g).map(c => ({ c, key: SportsPage.channelKey(c), ...this.airing(g, c) })).filter(a => a.end > now);
        if (!airings.length) airings = [{ c: ev.channel, key: SportsPage.channelKey(ev.channel), start: ev.start, end: ev.end }];
        const rec = pick ? null : SportsPage.recordingOf(g);
        // Opus review of #327: the chosen channel is never switched silently: one whose airing has ended by now leaves
        // the choice to the person
        const index = channel ? airings.findIndex(a => a.key === channel) : 0;
        const lost = index < 0 ? (g.channels || []).find(c => SportsPage.channelKey(c) === channel) : null;
        // #358: `screen` the window's page: main (the two rows), channel or extra (Extra time)
        const st = { g, airings, index, what: 0, whats: rec ? [] : this.recordWhats(g), screen: 'main',
            pre: null, post: null, defaults: null, schedule: null, rec, loaded: !rec, gone: false, busy: false, want: channel, move: null,
            error: lost && !rec ? `${lost.name} isn’t showing the game any more. Choose a channel to record on.` : null };
        const w = this.makeWindow({ kind: 'record', id, title: g.title, opener, label: `${rec ? 'Change recording of' : 'Record'} ${g.title}`,
            draw: () => this.recordMarkup(st), act: (name, el) => this.recordAct(name, el, st) });
        w.st = st;
        this.holdSteppers(w, st);
        if (rec) this.loadSchedule(st, w);
        this.loadRecordDefaults(w, st);
        return w;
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

    /**
     * #358: a − or + held down repeats (one minute each time) until it is let go; the click that ends a hold adds nothing
     * more. A single press is the click (recordAct), so a keyboard works the same.
     */
    holdSteppers(w, st) {
        const el = w.d.el;
        let timer = null;
        w.heldStep = false;
        // let go anywhere (the pressed button is redrawn as it repeats, so the release may land elsewhere); the click
        // that follows a hold, if any, comes in the same turn: after it, a press (or a key) steps again
        const stop = () => {
            const was = timer !== null || w.heldStep;
            clearTimeout(timer); timer = null;
            document.removeEventListener('pointerup', stop); document.removeEventListener('pointercancel', stop);
            if (was) setTimeout(() => { w.heldStep = false; }, 0);
        };
        el.addEventListener('pointerdown', (e) => {
            stop();
            w.heldStep = false;
            const b = e.target?.closest?.('[data-act="r-step"]');
            if (!b || b.disabled) return;
            document.addEventListener('pointerup', stop); document.addEventListener('pointercancel', stop);
            const field = b.getAttribute('data-field'), delta = Number(b.getAttribute('data-delta')) || 0;
            const tick = (ms) => {
                timer = setTimeout(() => {
                    w.heldStep = true;
                    if (this.window !== w || !this.stepPad(st, field, delta)) return stop();
                    w.redraw();
                    tick(SportsPage.STEP_REPEAT_MS);
                }, ms);
            };
            tick(SportsPage.HOLD_MS);
        });
        el.addEventListener('pointerleave', stop);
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
        const named = SportsPage.recordingOf(this.game(g.id) || g), id = SportsPage.gameIdOf(g);
        const slotEnd = (r) => SportsPage.rowGuideEnd(g, r);
        const overlaps = (r, w) => r.program_start < w.end && slotEnd(r) > w.start;
        // #353 (Codex): an overrunning channel's own guide end (C-R `guideEnd`), never the end rolled on for Watch
        const guide = (w, c) => (c && Number.isFinite(c.guideEnd) ? { start: w.start, end: c.guideEnd } : w);
        a = guide(a, a.c);
        const ours = (r) => {
            if (r.gameId) return Boolean(id) && r.gameId === id;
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
        const id = SportsPage.gameIdOf(g), end = SportsPage.guideEndOf(a.c, a.end);
        const slotEnd = (r) => SportsPage.rowGuideEnd(g, r);
        // naming none (Codex sign-off 2): on its own channel, during the game's guide airing THERE (an unrelated programme
        // on a channel that shows the game at another time is not this game's)
        const during = (r, c) => { const w = this.airing(g, c); return r.program_start < SportsPage.guideEndOf(c, w.end) && slotEnd(r) > w.start; };
        return (rows || []).find(r => r && r.status === 'cancelling' && r.program_start < end && slotEnd(r) > a.start
            && (r.gameId ? Boolean(id) && r.gameId === id : SportsPage.slotsOf(g).some(c => SportsPage.rowOnChannel(r, c) && during(r, c)))) || null;
    },

    /**
     * The record window's content (no score: title, league, the date and time once, channels) and its buttons (#358, Mark's
     * final design): the main page (What, then two rows: Channel and Extra time), or one of the pages they open (Channel:
     * a row per channel; Extra time: Start early and Finish late, − and +), each with Back.
     */
    recordMarkup(st) {
        if (st.screen === 'channel') return this.recordChannelMarkup(st);
        if (st.screen === 'extra') return this.recordExtraMarkup(st);
        const V = SportView, e = V.e, P = SportsPage, now = this.now(), g = st.g, changing = !!st.rec;
        const chosen = st.airings[st.index] || null, a = chosen || st.airings[0], leagueName = V.label(g.league, this.labels);
        const kicker = ['RECORD', leagueName ? String(leagueName).toUpperCase() : null].filter(Boolean).join(' · ');
        const two = Array.isArray(g.competitors) && g.competitors.length === 2;
        let html = `<div class="rhead">${two ? `<span class="rbadges" aria-hidden="true">${g.competitors.map(c => V.badge(c.name, c.logo, 40, g.league)).join('')}</span>` : ''}`
            + `<span class="rht"><span class="rk">${e(kicker)}</span><span class="rmeta pig-amount">${e(`${P.day(a.start, now)} · ${P.range(a)}`)}</span></span></div>`;
        const status = changing ? (st.schedule ? st.schedule.status : st.rec.status) : null;
        if (changing) {
            const words = st.gone ? 'Ended' : status === 'recording' ? 'Recording now' : status === 'waiting' ? 'Waiting to record' : 'Set to record';
            html += `<p class="rset${st.gone ? ' off' : ''}"><span class="rdot" aria-hidden="true"></span>${e(words)}</p>`;
        }
        if (changing && st.move && !st.gone) {
            const on = (st.airings[st.index] && st.airings[st.index].c.name) || st.schedule.channel_name || '';
            html += `<div class="rmove"><p>${e(on ? `Set to record on ${on}.` : 'Set to record on another channel.')}</p>`
                + `<button type="button" class="pill" data-act="r-move" data-key="r:move"${st.busy ? ' disabled' : ''}>${V.ICON.rec}${e(`Record on ${st.move.c.name} instead`)}</button></div>`;
        }
        // What: this game, or a rule (not when it is set to record: it is one schedule)
        const what = st.whats[st.what];
        if (st.whats.length) {
            html += `<div class="rseg" role="radiogroup" aria-label="What to record" style="--n:${st.whats.length}">`;
            const offs = [];
            st.whats.forEach((w, i) => {
                const on = i === st.what, off = (w.kind === 'team' && !this.teamSport(w, g)) || (w.kind === 'league' && Object.keys(this.catalog || {}).length > 0 && !Object.hasOwn(this.leagueSports, w.league)); // not in the catalogue: no fixtures
                if (off) offs.push(this.whatLabel(w, st));
                html += `<button type="button" class="rsegb${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-act="r-what" data-index="${i}" data-key="r:what:${i}"${off ? ' disabled' : ''}>${e(this.whatLabel(w, st))}</button>`;
            });
            html += '</div>';
            // a choice that is off says why (no room in the switch)
            if (offs.length) html += `<p class="rnote">${e(`${offs.join(', ')}: not available, PigTV doesn’t know this league’s sport.`)}</p>`;
        }
        // the two rows: Channel (none for a rule: it records each game on that game's own channel) and Extra time
        const rows = [];
        if (!what || what.kind === 'this') {
            const c = chosen && chosen.c;
            const value = c ? `<b>${e(c.name)}</b>${V.copyBadge(c)}` : '<b>Choose a channel</b>';
            // one channel to record on: nothing to choose; set to record: it records where it was set (Record on … instead)
            rows.push(this.recordRow('channel', 'Channel', value, !changing && (st.airings.length > 1 || !chosen)));
        }
        rows.push(this.recordRow('extra', 'Extra time', `<b>${e(this.extraWords(st))}</b>`, !changing || (st.loaded && !st.gone)));
        html += `<div class="rlist">${rows.join('')}</div>`;
        if (!changing && a.start <= now) html += `<p class="rnote">${e('It has started: only the rest of it is recorded.')}</p>`;
        if (changing && st.gone) html += `<p class="rnote">${e(P.GONE)}</p>`;
        if (st.error) html += `<p class="rerr" role="alert">${e(st.error)}</p>`;
        // the buttons: Cancel and Record game (Record every game, Cancelling…); set to record: Cancel recording (Stop
        // recording) and Done.
        // #353 (D-72): this airing's recording is being cancelled: a disabled "Cancelling…" in place of Record game
        // (Codex sign-off) from the card as the last refresh has it, never the one the window opened with
        // #347: or the server has refused it as still being cancelled (409 `cancelling`), until the schedule list says that
        // schedule's cancel has ended (recheckRefusal)
        const going = !changing && chosen && (!what || what.kind === 'this') && (P.refusedHere(st) || P.cancellingFor(this.game(g.id) || g, chosen));
        const primary = changing ? 'Done' : what && what.kind !== 'this' ? 'Record every game' : going ? 'Cancelling…' : 'Record game';
        const off = st.busy || (!changing && (!!going || (!chosen && (!what || what.kind === 'this'))));
        const second = changing
            ? P.footerButton(status === 'recording' ? 'Stop recording' : 'Cancel recording', 'btn btn-danger', 'r-cancel', st.busy || st.gone || (!st.schedule && status !== 'recording'))
            : P.footerButton('Cancel', 'btn btn-secondary', 'r-close', st.busy);
        return { body: html, footer: [second, P.footerButton(primary, 'btn btn-primary', 'r-save', off)] };
    },

    /** #358: a row of the main page: its name, its value, and › when it opens a page (`opens`). */
    recordRow(to, name, value, opens) {
        const inner = `<span class="rrn">${SportView.e(name)}</span><span class="rrv">${value}</span>`;
        return opens
            ? `<button type="button" class="rrow" data-act="r-screen" data-to="${to}" data-key="r:row:${to}">${inner}<span class="rchev" aria-hidden="true">${SportView.ICON.chev}</span></button>`
            : `<div class="rrow">${inner}</div>`;
    },

    /**
     * #358: the Channel page: one row per channel name (D-65: a row with several qualities has its chips, the chosen one
     * pressed), a tick on the chosen one, BEST on the first; the day and time only when the airings differ in time (a
     * Test's two days, a later showing). Choosing one returns to the main page.
     */
    recordChannelMarkup(st) {
        const V = SportView, e = V.e, P = SportsPage, now = this.now();
        let html = `${P.subHead('Channel')}<div class="ron rlist" role="radiogroup" aria-label="Channel">`;
        const first = st.airings[0];
        const timed = st.airings.some(x => x.start !== first.start || x.end !== first.end);
        const indexOf = (c) => st.airings.findIndex(x => x.c === c);
        V.channelGroups(st.airings.map(x => x.c)).forEach((row, n) => {
            const copies = row.chips.flatMap(x => x.channels), single = copies.length === 1;
            const picked = copies.find(c => indexOf(c) === st.index) || null;
            const i = indexOf(picked || row.chips[0].channels[0]), x = st.airings[i], on = !!picked;
            const days = P.severalAirings(row);
            const chips = row.chips.length > 1 ? this.chipsHtml(row, (chip) => { const k = indexOf(chip.channels[0]);
                return ` type="button" data-act="r-on" data-index="${k}" data-key="r:q:${k}" aria-label="${e(`Record ${row.name} in ${P.chipWords(row, chip, days)}`)}"`; }, picked, days) : '';
            const shownChip = picked ? row.chips.find(ch => ch.channels.includes(picked)) : row.chips[0];
            const badge = row.chips.length > 1 ? this.bestBadge(row, shownChip.q) : single ? V.copyBadge(x.c) : V.qualityBadge(row.chips[0].q);
            const when = timed ? `<span class="pig-amount">${e(`${P.day(x.start, now)} ${P.range(x)}`)}</span>` : '';
            const best = n === 0 ? '<span class="rbest">BEST</span>' : '';
            const button = `<button type="button" class="rchoice rch${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-act="r-on" data-index="${i}" data-key="r:on:${i}"><span class="rtick" aria-hidden="true">${on ? P.TICK : ''}</span><span class="rcht"><b>${e(single ? x.c.name : row.name)}</b>${when}</span>${best}${badge}</button>`;
            html += chips ? `<div class="rchg"${this.phone ? ` data-hold="${e(row.key)}"` : ''}>${button}${chips}</div>` : button;
        });
        html += '</div>';
        return { body: html, footer: [] };
    },

    /**
     * #358: the Extra time page: Start early and Finish late, one minute per press of − or + (held: repeats), within the
     * server's ranges; no words besides. Once it records Start early is "Started", with no − or +.
     */
    recordExtraMarkup(st) {
        const e = SportView.e, P = SportsPage, p = this.recordPad(st), locks = P.padLocks(st);
        const started = !!st.rec && !!st.schedule && st.schedule.status === 'recording';
        const stepper = (field, name, max) => {
            const locked = locks[field], id = `sp-rec-${field}`;
            // Codex #358 (medium): a usual not known yet (Settings unread) shows "—", with − and + off
            const unknown = p[field] == null;
            const value = field === 'pre' && started ? 'Started' : unknown ? '—' : `${p[field]} min`;
            const btn = (delta, label, sign, off) => `<button type="button" class="rstep" data-act="r-step" data-field="${field}" data-delta="${delta}" data-key="r:${field}:${delta}" aria-label="${label}" aria-controls="${id}"${off ? ' disabled' : ''}>${sign}</button>`;
            return `<div class="rstepper${locked ? ' off' : ''}"><span class="rrn">${e(name)}</span>`
                + (locked ? '' : btn(-1, `${name}: one minute less`, '−', unknown || p[field] <= 0))
                + `<span class="rval pig-amount" id="${id}" aria-live="polite">${e(value)}</span>`
                + (locked ? '' : btn(1, `${name}: one minute more`, '+', unknown || p[field] >= max)) + '</div>';
        };
        const html = `${P.subHead('Extra time')}${stepper('pre', 'Start early', P.MAX_PRE)}${stepper('post', 'Finish late', P.MAX_POST)}`
            + (st.error ? `<p class="rerr" role="alert">${e(st.error)}</p>` : '');
        return { body: html, footer: [] };
    },

    recordAct(name, el, st) {
        const w = this.window;
        switch (name) {
            case 'r-what':
                // Codex #358 (medium): a change equal to the old What's usual is not carried over to the new one
                SportsPage.dropUsual(st, this.recordUsual(st));
                st.what = Number(el.getAttribute('data-index')) || 0;
                return w?.redraw();
            case 'r-on': st.index = Number(el.getAttribute('data-index')) || 0; st.error = null; st.screen = 'main'; return w?.redraw('r:row:channel');
            case 'r-screen': {
                const to = el.getAttribute('data-to'), from = st.screen;
                st.screen = to === 'channel' || to === 'extra' ? to : 'main';
                return w?.redraw(st.screen === 'main' ? `r:row:${from}` : 'r:back');
            }
            case 'r-step':
                // the click that ends a hold has stepped already
                if (w && w.heldStep) { w.heldStep = false; return undefined; }
                if (this.stepPad(st, el.getAttribute('data-field'), Number(el.getAttribute('data-delta')) || 0)) w?.redraw();
                return undefined;
            case 'r-close': return this.closeWindow();
            case 'r-cancel': return this.cancelRecording(st);
            case 'r-move': return this.moveRecording(st, w);
            // set to record: Done saves what changed (PUT), else only closes
            case 'r-save':
                if (st.rec && !st.busy && (!st.loaded || st.gone || !st.schedule || !SportsPage.change(st))) return this.closeWindow();
                return this.saveRecord(st, w);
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
        };
        const entry = { id, gameId: SportsPage.cancelKey(g), notice: null, sending: null };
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
                const ended = (err) => !!err && (err.status === 410 || (err.status === 409 && err.code === 'ended'));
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
                        if (ended(err)) return done();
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
        const start = Number(row().program_start) - (Number(row().pre_buffer_min) || 0) * 60000;
        return Number.isFinite(start) ? start <= Date.now() : null;
    },

    async stopRecording(st) {
        const { g, rec } = st;
        this.closeWindow();
        if (!await PopUp.askStop(g.title)) return;
        try {
            await API.recordings.cancelScheduled(rec.id);
            UI.toast(`Recording of ${g.title} stopped.`);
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
        let moved;
        try {
            // #329 (Codex round 1): one request, one transaction on the server: the schedule itself moves (its game, padding
            // and id kept), or nothing changes (already recording, finished, or the channel refused)
            // 1080 (#329, Codex round 2): with the channel's stable id, so a lineup sync since the page loaded moves it to
            // that channel wherever it is now listed, or refuses (409), never to whatever took its old position
            moved = await API.recordings.moveScheduled(from.id, { sourceId: Number(c.sourceId), channelItemId: c.id,
                ...(c.stableId ? { stableId: String(c.stableId) } : {}), channelName: c.name, programStart: to.start, programEnd: to.end });
        } catch (err) {
            st.busy = false;
            const words = UI.errorText(err, `It couldn’t be set to record on ${c.name}.`);
            st.error = err && err.status === 409 ? words : `${words} It still records on ${was}.`;
            if (this.window === w) w.redraw(); else UI.toast(st.error, { kind: 'error' });
            return;
        }
        const text = `Now recording on ${(moved && moved.channel_name) || c.name} instead of ${was}.`;
        st.busy = false;
        if (this.window === w) this.closeWindow();
        UI.toast(text);
        this.refresh();
    },

    /** The primary button: Save changes (PUT), a rule (C-M `team`, or `sport` for a league), or this game on the chosen channel. */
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
        if (toast) {
            if (this.window === w) this.closeWindow();
            UI.toast(toast);
            this.refresh();
        } else if (this.window === w) w.redraw();
        // Opus review of #327: the window was closed while it saved: its failure is still told
        else if (st.error) UI.toast(st.error, { kind: 'error' });
    },

    /** What the primary button does; answers the notice to show, or null (the page says why); throws a failure. */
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
            return 'Recording changed.';
        }
        const what = st.whats[st.what] || { kind: 'this' };
        if (what.kind === 'team') {
            // always a `team` rule (the team's games from the fixture), never a guide keyword
            const sport = this.teamSport(what, g);
            if (!sport) throw plain('PigTV doesn’t know this league’s sport, so every game of the team can’t be recorded.');
            await failing('The rule could not be added.', () => API.recordings.addRule({ kind: 'team', match: what.name, sport, ...pad }));
            return `Recording every ${what.name} game.`;
        }
        if (what.kind === 'league') {
            await failing('The rule could not be added.', () => API.recordings.addRule({ kind: 'sport', match: what.league, ...pad }));
            return `Recording every ${SportView.label(what.league, this.labels)} game.`;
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
            channelName: c.name, title: g.title, programStart: a.start, programEnd: a.end, ...pad, ...(SportsPage.gameIdOf(g) ? { gameId: SportsPage.gameIdOf(g) } : {}) })
            .catch((err) => { if (err && typeof err === 'object') err.airing = sent; throw err; }));
        const already = SportsPage.already(made);
        if (already) return already;
        const clash = Array.isArray(made?.conflictsWith) && made.conflictsWith.length;
        return clash ? `Set to record on ${c.name}. It clashes with ${made.conflictsWith.map(x => x.title || x).join(', ')}.` : `Set to record on ${c.name}: ${g.title}.`;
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
     * Codex #358 (medium): a new recording or rule keeps no change that equals the usual (back to it with + then −): it is
     * left unsent, so the server applies its own usual, never a copy pinned under a What with a different one.
     */
    dropUsual(st, usual) {
        if (st.rec) return;
        for (const field of ['pre', 'post']) if (st[field] != null && st[field] === usual[field]) st[field] = null;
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

 // D-65: touch and hold, as iOS's long press
/** #358: Extra time's steppers: the server's ranges (C-M: 0-60 and 0-180 whole minutes), and a held press's pace. */
SportsPage.MAX_PRE = 60;
SportsPage.MAX_POST = 180;
SportsPage.STEP_REPEAT_MS = 90;
SportsPage.TICK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
/** A record window button (its footer). */
SportsPage.footerButton = (text, cls, name, disabled = false) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.textContent = text; b.setAttribute('data-act', name); b.setAttribute('data-key', `r:${name}`);
    if (disabled) b.disabled = true;
    return b;
};
/** #358: a record window page's Back and its heading. */
SportsPage.subHead = (title) => `<button type="button" class="rback" data-act="r-screen" data-to="main" data-key="r:back">${SportView.ICON.back}Back</button><h3 class="rsub">${SportView.e(title)}</h3>`;
