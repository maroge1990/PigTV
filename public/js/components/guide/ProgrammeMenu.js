/**
 * A programme's own window: what it is, Watch now, Record and Cancel.
 * One part of EpgGuide (components/EpgGuide.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(EpgGuide.prototype, {
    /**
     * The programme menu (Apple's ProgrammeMenu): what is on, when and where; Watch now when it is on air; Record or
     * Cancel recording as it already is or not; Record every episode; Extra time, on a page of its own.
     */
    async showProgramDetails(data) {
        // W2: where keyboard focus goes back to when the details close (the programme, by identity).
        const origin = this.focusIdentity();
        const opener = document.activeElement;
        const dialog = UI.dialog.create({ title: data.title || 'Programme details', className: 'popup popup-form', onClose: () => this.restoreFocus(origin) });
        const { body, footer } = dialog, tooSoon = PopUp.careful(dialog);
        // One thing at a time: while something is being sent nothing here can change or be sent too.
        let busy = false;
        const alone = (run) => async () => {
            busy = true; body.setAttribute('aria-busy', 'true');
            try { return await run(); } finally { busy = false; body.removeAttribute('aria-busy'); }
        };

        const start = new Date(data.start);
        const stop = new Date(data.stop);
        const now = Date.now();
        const hasChannel = !!(data.sourceId && data.channelId);
        const onAir = hasChannel && start.getTime() <= now && stop.getTime() > now;
        const canRecord = data.recordable === 'true' && hasChannel;
        const scheduled = hasChannel ? this.scheduleFor(data.sourceId, data.channelId, start.getTime(), data.stableId, data.title, data.guideId) : null;

        const where = [data.channelName, UI.dateRange(start, stop)].filter(Boolean).join(' · ');
        const status = !scheduled ? '' : scheduled.status === 'recording' ? 'Recording now' : scheduled.status === 'waiting' ? 'Waiting to record' : 'Set to record';
        PopUp.heading(dialog)({ title: data.title || 'Programme details', meta: [where, status] });

        // One rose button at the foot: Watch now when it is on air, else Record. Everything else is a row.
        const main = onAir ? ['modal-watch', 'Watch now'] : canRecord && !scheduled ? ['modal-record', 'Record'] : null;
        const rows = [];
        if (canRecord && !scheduled && onAir) rows.push(['modal-record', 'Record']);
        // Cancel first: it has the focus when the window opens, and an Undo.
        if (scheduled) rows.push(['modal-cancel-recording', scheduled.status === 'recording' ? 'Stop recording' : 'Cancel recording', true]);
        // #62: as the Apple app's Record page: every new episode (newOnly true) or every episode, repeats too (false).
        if (canRecord) rows.push(['modal-record-series-new', 'Record every new episode'], ['modal-record-series', 'Record every episode']);

        // Extra time: only what was changed is sent, the server applies the usual (Settings' padding) for the rest.
        const st = { screen: 'main', pre: null, post: null, usual: { pre: null, post: null } };
        const pad = () => ({ pre: st.pre ?? st.usual.pre, post: st.post ?? st.usual.post, usual: st.usual });
        const changed = () => ({ ...(st.pre != null ? { preBufferMin: st.pre } : {}), ...(st.post != null ? { postBufferMin: st.post } : {}) });
        const actions = {};
        const draw = (focus = document.activeElement?.getAttribute?.('data-key')) => {
            const e = UI.escape, extra = st.screen === 'extra';
            body.innerHTML = extra ? PopUp.backHtml('Extra time') + ExtraTime.html(pad())
                : (data.description ? `<p class="popup-text">${e(data.description)}</p>` : '')
                + (canRecord && !scheduled ? `<button type="button" class="popup-row" id="modal-extra" data-act="r-screen" data-to="extra" data-key="r:row:extra"><span class="popup-words"><span class="popup-label">Extra time</span></span><span class="popup-value pig-amount" id="modal-extra-value">${e(ExtraTime.words(pad()))}</span>${PopUp.CHEVRON}</button>` : '')
                + rows.map(([id, label, danger]) => `<button type="button" class="popup-row${danger ? ' is-danger' : ''}" id="${id}"><span class="popup-label">${label}</span></button>`).join('');
            footer.innerHTML = main && !extra ? `<button type="button" class="btn btn-primary" id="${main[0]}">${main[1]}</button>` : '';
            for (const [id, run] of Object.entries(actions)) { const b = dialog.el.querySelector(`#${id}`); if (b) b.onclick = (ev) => (tooSoon(ev) || (busy && id !== 'modal-watch') ? undefined : run()); }
            if (focus) ExtraTime.refocus(dialog.el, focus);
        };
        body.addEventListener('click', (e) => {
            const to = e.target?.closest?.('[data-act="r-screen"]')?.getAttribute('data-to');
            if (!to || busy || tooSoon(e)) return;
            st.screen = to;
            draw(to === 'extra' ? 'r:back' : 'r:row:extra');
        });
        // Escape on a page of the menu goes back to the menu, keeping what was chosen there (#576).
        dialog.el.addEventListener('cancel', (e) => {
            if (st.screen === 'main') return;
            e.preventDefault();
            st.screen = 'main';
            draw('r:row:extra');
        });
        ExtraTime.listen(dialog.el, (field, delta) => {
            const next = ExtraTime.step(pad(), field, delta);
            if (next === null || busy || !dialog.isOpen()) return false;
            st[field] = next === st.usual[field] ? null : next;
            draw();
            return true;
        });

        const close = () => dialog.close();

        if (onAir) {
            actions['modal-watch'] = () => {
                close();
                return this.playChannel(data.channelName, data.channelId, data.sourceId, data.stableId);
            };
        }
        if (scheduled) {
            // #417: cancels and stops go to the cancel-only route, never the DELETE (which would remove one that failed or
            // was missed meanwhile with its failed recordings and files); nothing left to cancel (409 `ended`, 410) is said
            // plainly and the Guide shows what the server holds.
            const ended = (err) => !!err && (err.status === 410 || (err.status === 409 && err.code === 'ended'));
            const endedText = `${data.title} had already ended, so there was nothing to cancel.`;
            // (a second press while the first is being checked would cancel it twice, and lose its Undo: alone)
            actions['modal-cancel-recording'] = alone(async () => {
                if (scheduled.status === 'recording') {
                    // Stopping ends a recording for good, so it asks first; then it happens at once.
                    close();
                    if (!await PopUp.askStop(data.title)) return;
                    try {
                        await API.recordings.cancelScheduled(scheduled.id);
                        UI.toast(`Recording stopped: ${data.title}`);
                    } catch (err) {
                        if (ended(err)) UI.toast(endedText);
                        else UI.toast(UI.errorText(err, 'Could not stop the recording.'), { kind: 'error' });
                    }
                    await this.loadSchedules();
                    this.syncRecordingMarks?.();
                    return;
                }
                // Moved to another channel or airing since this menu opened (it keeps its id): not this programme's to cancel.
                // Not known (the read failed): nothing is sent, and the menu stays to try again. Gone from the list: the server says it ended.
                // a slow server is waited for in words, not in silence (#564)
                const button = dialog.el.querySelector('#modal-cancel-recording'), was = button?.innerHTML;
                if (button) button.innerHTML = '<span class="popup-label">Cancelling…</span>';
                if (!await this.loadSchedules()) {
                    if (button) button.innerHTML = was;
                    if (dialog.isOpen()) UI.toast('Could not check the recording, so nothing was cancelled. Try again.', { kind: 'error' });
                    return;
                }
                // Closed meanwhile: nothing is cancelled. Opened again and cancelled there, that one has the Undo.
                if (!dialog.isOpen()) return;
                const row = this.schedules.find((r) => r.id === scheduled.id);
                if (row && !this.isBooking(row, data.sourceId, data.channelId, start.getTime(), data.stableId, data.title, data.guideId)) {
                    this.syncRecordingMarks?.();
                    close();
                    UI.toast(`${data.title} is no longer set to record here, so nothing was cancelled.`);
                    return;
                }
                // Cancelled at once with a 10 s Undo; the request waits for it. Recording it again meanwhile is that Undo.
                const booking = row || scheduled;
                this.cancelled.add(scheduled.id);
                this.schedules = this.schedules.filter((r) => r.id !== scheduled.id);
                this.syncRecordingMarks?.();
                close();
                UI.undoable(`Recording cancelled: ${data.title}`, {
                    failText: 'Could not cancel the recording.',
                    booking,
                    undo: async () => { this.cancelled.delete(scheduled.id); await this.loadSchedules(); this.syncRecordingMarks?.(); },
                    commit: async (ctl = {}) => {
                        // It may have started in those 10 s: then only Stop, which asks, ends it.
                        ctl.hold?.();
                        this.cancelled.delete(scheduled.id);
                        const leaving = () => !!(ctl.leaving ?? ctl.keepalive);
                        const read = !leaving() && await Promise.race([this.loadSchedules(), ...(ctl.left ? [ctl.left.then(() => false)] : [])]);
                        if (ctl.withdrawn) { ctl.dispatched?.(); return; } // recorded again meanwhile
                        const now = this.schedules.find((r) => r.id === scheduled.id) || booking;
                        const begins = Number(now.program_start) - (Number(now.pre_buffer_min) || 0) * 60000;
                        // a fresh answer says whether it records; without one, its start having passed does
                        if (now.status === 'recording' || (!read && now.status !== 'waiting' && begins <= Date.now())) {
                            ctl.dispatched?.();
                            this.syncRecordingMarks?.();
                            UI.toast(`${data.title} has started recording, so it was not cancelled.`);
                            return;
                        }
                        const sent = API.recordings.cancelScheduled(scheduled.id, { keepalive: true, booking });
                        ctl.dispatched?.(sent);
                        try { await sent; }
                        catch (err) {
                            const kept = API.recordings.notCancelled(err, data.title);
                            if (!kept && !ended(err)) throw err;
                            UI.toast(kept || endedText);
                        }
                        finally { if (!leaving()) { await this.loadSchedules(); this.syncRecordingMarks?.(); } }
                    }
                });
            });
        }
        if (canRecord) {
            actions['modal-record'] = alone(async () => {
                const made = await this.scheduleRecording({ ...data, ...changed(), typed: changed() });
                await this.loadSchedules();
                this.syncRecordingMarks?.();
                if (made) close();
            });
            // R5: every airing of this title on this channel; #62: `newOnly` is always sent, as the Apple app sends it.
            const addSeries = (newOnly) => alone(async () => {
                // Its cancel still waiting for the Undo goes first, so the new rule books this one or leaves it out by itself.
                // Booked by a rule, its cancel would be a no to that episode for good, and it may be about to go out: it is
                // held back while the rule is asked for (#582). Added: taken back. Not added: it goes on with its Undo.
                const byRule = !!UI.waitingCancel(this.airingOf(data))?.rule_id;
                const release = byRule ? UI.holdCancel(this.airingOf(data)) : null;
                let kept = null; // one already checking before it is sent cannot be held: it is taken back at once
                if (byRule && !release) kept = await this.keepBooking(data);
                else if (!byRule) await UI.settleBooking(this.airingOf(data));
                const takeBack = async () => { if (release) kept = await this.keepBooking(data); };
                try {
                    const rule = await API.recordings.addRule({ kind: 'series', match: data.title, sourceId: parseInt(data.sourceId, 10),
                        channelId: data.channelId, ...(data.stableId ? { stableId: data.stableId } : {}), channelName: data.channelName, ...changed(), newOnly });
                    await takeBack(); // before the notice below, which would end the Undo's
                    UI.toast(`Series rule added: ${data.title}${newOnly ? ' (new episodes only)' : ''} (${rule.scheduled || 0} scheduled)`);
                    if (kept) await this.changeKept(kept, changed());
                    close();
                } catch (err) {
                    // Refused (4xx), there is no rule. No answer or a server fault: it may have been added, so the rules
                    // are read before the cancel taken back goes (null: not known, and it is not sent).
                    const refused = err?.status >= 400 && err.status < 500;
                    const added = (release || kept) && !refused ? await this.hasSeriesRule(data) : false;
                    if (added) {
                        await takeBack();
                        UI.toast(`Series rule added: ${data.title}${newOnly ? ' (new episodes only)' : ''}`);
                        await this.changeKept(kept, changed());
                        close();
                    } else if (added === null) {
                        await takeBack();
                        console.error('Could not add the series rule:', err);
                        UI.toast(`Could not check whether the series rule was added, so ${data.title} was not cancelled.`, { kind: 'error' });
                    } else {
                        UI.toast(UI.errorText(err, 'Could not add the series rule.'), { kind: 'error' });
                        release?.();
                        if (kept) {
                            try { await API.recordings.cancelScheduled(kept.id, { booking: kept }); }
                            catch (e) {
                                if (!API.recordings.nothingToCancel(e)) UI.toast(API.recordings.notCancelled(e, data.title) || UI.errorText(e, 'Could not cancel the recording.'), { kind: 'error' });
                            }
                        }
                    }
                }
                await this.loadSchedules();
                this.syncRecordingMarks?.();
            });
            actions['modal-record-series-new'] = addSeries(true);
            actions['modal-record-series'] = addSeries(false);
        }

        draw(null);
        dialog.open(opener);

        if (canRecord && !scheduled) API.settings.get().then((settings) => {
            const minutes = (n) => (Number.isInteger(n) ? n : null);
            st.usual = { pre: minutes(settings.defaultPreBufferMin), post: minutes(settings.defaultPostBufferMin) };
            if (st.screen === 'extra' && dialog.isOpen()) draw();
        }).catch(() => { /* its steppers stay off */ });
    }
});
