/**
 * A programme's own window: what it is, Watch now, Record and Cancel.
 * One part of EpgGuide (components/EpgGuide.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(EpgGuide.prototype, {
    /**
     * The programme menu (Apple's ProgrammeMenu): what is on, when and where; Watch now when it is on air; Record or
     * Cancel recording as it already is or not; Record every episode; the buffers under Options.
     */
    async showProgramDetails(data) {
        // W2: where keyboard focus goes back to when the details close (the programme, by identity).
        const origin = this.focusIdentity();
        const opener = document.activeElement;
        const dialog = UI.dialog.create({ title: data.title || 'Programme details', onClose: () => this.restoreFocus(origin) });
        const { body, footer } = dialog;

        const start = new Date(data.start);
        const stop = new Date(data.stop);
        const now = Date.now();
        const hasChannel = !!(data.sourceId && data.channelId);
        const onAir = hasChannel && start.getTime() <= now && stop.getTime() > now;
        const canRecord = data.recordable === 'true' && hasChannel;
        const scheduled = hasChannel ? this.scheduleFor(data.sourceId, data.channelId, start.getTime(), data.stableId, data.title, data.guideId) : null;

        // #276 (C2): the dialog opens at once with the usual buffers; the saved defaults replace them when they arrive
        // (unless they have been typed over by then).
        const defaultPre = 1, defaultPost = 5;

        const where = [data.channelName, UI.dateRange(start, stop)].filter(Boolean).join(' · ');
        const status = scheduled ? (scheduled.status === 'recording' ? 'Recording now' : 'Recording scheduled') : '';
        body.innerHTML = `
      <p class="programme-menu-when pig-amount">${UI.escape(where)}</p>
      ${status ? `<p class="programme-menu-status" id="programme-menu-status" role="status">${UI.escape(status)}</p>` : ''}
      <p>${UI.escape(data.description || 'No description available')}</p>
      ${canRecord && !scheduled ? `
        <details class="record-options" id="record-options">
          <summary>Options</summary>
          <label>Start recording (min before): <input type="number" id="record-pre-buffer" min="0" max="60" value="${defaultPre}" style="width: 60px;"></label>
          <label style="margin-left: var(--space-md);">Stop recording (min after): <input type="number" id="record-post-buffer" min="0" max="120" value="${defaultPost}" style="width: 60px;"></label>
        </details>
      ` : ''}
    `;

        // One rose button: the first action that applies (Watch now when it is on air, else the record action).
        const actions = [];
        if (onAir) actions.push(['modal-watch', 'Watch now']);
        if (scheduled) actions.push(['modal-cancel-recording', scheduled.status === 'recording' ? 'Stop recording' : 'Cancel recording']);
        else if (canRecord) actions.push(['modal-record', 'Record']);
        // #62: as the Apple app's Record page: every new episode (newOnly true) or every episode, repeats too (false).
        if (canRecord) actions.push(['modal-record-series-new', 'Record every new episode'], ['modal-record-series', 'Record every episode']);
        footer.innerHTML = actions.map(([id, label], i) => `<button class="btn ${i === 0 ? 'btn-primary' : 'btn-secondary'}" id="${id}">${label}</button>`).join('')
            + '<button class="btn btn-secondary" id="modal-close" data-dialog-close>Close</button>';

        const close = () => dialog.close();
        dialog.open(opener);

        if (onAir) {
            footer.querySelector('#modal-watch').onclick = () => {
                close();
                return this.playChannel(data.channelName, data.channelId, data.sourceId);
            };
        }
        if (scheduled) {
            // #417: cancels and stops go to the cancel-only route, never the DELETE (which would remove one that failed or
            // was missed meanwhile with its failed recordings and files); nothing left to cancel (409 `ended`, 410) is said
            // plainly and the Guide shows what the server holds.
            const ended = (err) => !!err && (err.status === 410 || (err.status === 409 && err.code === 'ended'));
            const endedText = `${data.title} had already ended, so there was nothing to cancel.`;
            let asked = false; // a second press while the first is being checked would cancel it twice, and lose its Undo
            footer.querySelector('#modal-cancel-recording').onclick = async () => {
                if (asked) return;
                asked = true;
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
                if (!await this.loadSchedules()) { asked = false; if (dialog.isOpen()) UI.toast('Could not check the recording, so nothing was cancelled. Try again.', { kind: 'error' }); return; }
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
                        if (now.status === 'recording' || (!read && begins <= Date.now())) {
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
            };
        }
        if (canRecord) {
            const preInput = body.querySelector('#record-pre-buffer'), postInput = body.querySelector('#record-post-buffer');
            const inputs = [preInput, postInput].filter(Boolean);
            for (const input of inputs) input.addEventListener('input', () => { input.dataset.typed = 'true'; UI.fieldError(input, ''); });
            if (preInput && postInput) {
                API.settings.get().then((settings) => {
                    if (settings.defaultPreBufferMin !== undefined && !preInput.dataset.typed) preInput.value = settings.defaultPreBufferMin;
                    if (settings.defaultPostBufferMin !== undefined && !postInput.dataset.typed) postInput.value = settings.defaultPostBufferMin;
                }).catch(() => { /* the usual buffers stay */ });
            }
            // A bad number is said under its field and nothing is sent (C13); the Options open to show it.
            const buffers = () => {
                if (!preInput || !postInput) return {}; // not shown (already scheduled): the server's defaults
                const preBufferMin = UI.readWholeNumber(preInput), postBufferMin = UI.readWholeNumber(postInput);
                if (preBufferMin === null || postBufferMin === null) { body.querySelector('#record-options').open = true; return null; }
                return { preBufferMin, postBufferMin };
            };
            /** The minutes typed over the usual ones. */
            const typed = () => ({ ...(preInput?.dataset?.typed ? { preBufferMin: UI.readWholeNumber(preInput) } : {}),
                ...(postInput?.dataset?.typed ? { postBufferMin: UI.readWholeNumber(postInput) } : {}) });
            const recordButton = footer.querySelector('#modal-record');
            if (recordButton) recordButton.onclick = async () => {
                const chosen = buffers();
                if (!chosen) return;
                await this.scheduleRecording({ ...data, ...chosen, typed: typed() });
                await this.loadSchedules();
                this.syncRecordingMarks?.();
                close();
            };
            // R5: every airing of this title on this channel; #62: `newOnly` is always sent, as the Apple app sends it.
            const addSeries = (newOnly) => async () => {
                const chosen = buffers();
                if (!chosen) return;
                const { preBufferMin, postBufferMin } = chosen;
                // Its cancel still waiting for the Undo goes first, so the new rule books this one or leaves it out by itself.
                // Booked by a rule, its cancel would be a no to that episode for good: it is put back once the rule is there.
                const byRule = !!UI.waitingCancel(this.airingOf(data))?.rule_id;
                if (!byRule) await UI.settleBooking(this.airingOf(data));
                try {
                    const rule = await API.recordings.addRule({ kind: 'series', match: data.title, sourceId: parseInt(data.sourceId, 10),
                        channelId: data.channelId, ...(data.stableId ? { stableId: data.stableId } : {}), channelName: data.channelName, preBufferMin, postBufferMin, newOnly });
                    UI.toast(`Series rule added: ${data.title}${newOnly ? ' (new episodes only)' : ''} (${rule.scheduled || 0} scheduled)`);
                    if (byRule) await this.changeKept(await this.keepBooking(data), typed());
                } catch (err) {
                    UI.toast(UI.errorText(err, 'Could not add the series rule.'), { kind: 'error' });
                }
                await this.loadSchedules();
                this.syncRecordingMarks?.();
                close();
            };
            footer.querySelector('#modal-record-series-new').onclick = addSeries(true);
            footer.querySelector('#modal-record-series').onclick = addSeries(false);
        }
    }
});
