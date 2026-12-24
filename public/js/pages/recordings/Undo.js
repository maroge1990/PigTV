/**
 * Delete and cancel, with their Undo.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    // ---- delete and cancel, with Undo ----------------------------------------

    /**
     * The item leaves the page now; the request goes when the notice ends without Undo, or with keepalive when the
     * page is left, hidden or signed out of first (UI.undoable sends it exactly once, never after Undo).
     */
    defer({ key, message, failText, send, cancel = null }) {
        const near = this.neighbour(key);
        this.pending.set(key, { key, failText, send, committing: false, cancel: !!cancel, id: cancel && cancel.id, title: cancel && cancel.title });
        this.draw();
        UI.undoable(message, {
            undo: () => this.undo(key),
            commit: (ctl) => this.commitPending(key, ctl),
            booking: cancel && cancel.booking,
            focus: { undo: () => this.controlOf(key), end: () => (near && this.buttonOf(...near)) || this.landing() }
        });
    },

    /** The button that stands for a key ('recording:3', 'schedule:7', 'rule:2'), as [its action, its id]. */
    buttonKey(key) {
        const [kind, id] = key.split(':');
        if (kind === 'rule') return this.recurring().some(r => String(r.id) === id) ? ['rule', id] : ['waiting-game', id];
        if (kind === 'schedule' && (this.data.upcoming || []).some(x => String(x.id) === id)) return ['booking', id];
        const entry = this.allEntries().find(x => kind === 'schedule' ? x.key === `problem:${id}` : x.items.some(i => String(i.id) === id));
        return ['open', entry ? entry.key : ''];
    },
    controlOf(key) { return this.buttonOf(...this.buttonKey(key)); },

    /** The button after this key's (else before it), as [action, id], for focus once it has gone. */
    neighbour(key) {
        const [action, id] = this.buttonKey(key), mine = this.buttonOf(action, id);
        const list = mine && mine.closest ? mine.closest('.rec-grid, .rec-continue, #scheduled-section, #recurring-section') : null;
        const all = list ? [...list.querySelectorAll('.gcard-hit, .rec-row')] : [], i = all.indexOf(mine);
        const other = i < 0 ? null : all[i + 1] || all[i - 1];
        return other ? [other.dataset.action, other.dataset.id] : null;
    },

    /** Where focus goes when a list has nothing left to focus: its empty block's action, else its button at the top. */
    landing() {
        const { section } = this.view, el = this.lists[section];
        return (el && el.querySelector && el.querySelector('.state-block-action')) || document.getElementById(`${section}-tab`);
    },

    undo(key) {
        const entry = this.pending.get(key);
        if (!entry || entry.committing) return;
        this.pending.delete(key);
        this.draw();
    },

    /**
     * Sent once by UI.undoable (`ctl`: its control object; a plain `{ keepalive }` from a test). The DELETE always goes
     * with keepalive, so a page left while it is on its way does not drop it. A cancel first checks the recording has
     * not started; it holds its request meanwhile and stops waiting for a fresh read once the page is going.
     */
    async commitPending(key, ctl = {}, { refresh = true } = {}) {
        const leaving = () => !!(ctl.leaving ?? ctl.keepalive);
        const entry = this.pending.get(key);
        if (!entry || entry.committing) { ctl.dispatched?.(); return; }
        entry.committing = true;
        // A cancel whose recording has started in the 10 s is not sent: Stop, which asks first, is the way to end it.
        if (entry.cancel) {
            ctl.hold?.();
            let started;
            try { started = await this.hasStarted(entry.id, { fresh: !leaving(), left: ctl.left }); } catch { started = true; }
            if (started || ctl.withdrawn) {
                ctl.dispatched?.();
                this.pending.delete(key);
                this.draw();
                if (ctl.withdrawn) return; // recorded again meanwhile, on another page
                UI.toast(`${entry.title ? `${entry.title} has` : 'It has'} started recording, so it was not cancelled.`);
                return;
            }
        }
        // #417: a cancel goes to the cancel-only route (POST), never the DELETE: one that failed or was missed during the
        // Undo would otherwise be deleted with its failed recordings and their files. Only deletes send the DELETE.
        const request = entry.send({ keepalive: true });
        ctl.dispatched?.(request);
        try {
            await request;
        } catch (err) {
            this.pending.delete(key);
            this.draw();
            const kept = entry.cancel && API.recordings.notCancelled(err, entry.title);
            if (kept) {
                UI.toast(kept);
                if (refresh && !leaving()) await this.refresh();
                return;
            }
            if (entry.cancel && API.recordings.nothingToCancel(err)) {
                UI.toast(this.endedText(entry.title));
                if (refresh && !leaving()) await this.refresh();
                return;
            }
            UI.toast(UI.errorText(err, entry.failText), { kind: 'error' });
            return;
        }
        this.forget(key);
        this.pending.delete(key);
        this.draw();
        if (refresh && !leaving()) await this.refresh();
    },

    /**
     * Whether schedule `id` is recording now, from the freshest the page has: the scheduled list asked again (`fresh`,
     * when there is time to wait for an answer, and only until `left` resolves), else the list it holds, the shared feed
     * of recordings in progress, and its start (less its lead-in) having passed.
     */
    async hasStarted(id, { fresh = false, left = null } = {}) {
        const find = () => (this.data.upcoming || []).find(x => String(x.id) === String(id));
        if (fresh) {
            // The page going (or sign-out) while the list is read: decide at once from what is held (below).
            const read = this.fetchScheduled().then(() => 'read');
            const how = left ? await Promise.race([read, left.then(() => 'left')]) : await read;
            if (how === 'read' && !this.failed.scheduled) return !!find() && find().status === 'recording';
        }
        const item = find();
        if (item && item.status === 'recording') return true;
        const feed = this.app && this.app.recordingsFeed && this.app.recordingsFeed.latest;
        if (Array.isArray(feed) && feed.some(r => String(r.id) === String(id))) return true;
        // Waiting for a connection, its start passed or not: not begun. The server refuses the cancel if it has since (notStarted).
        if (!item || item.status === 'waiting') return false;
        const start = Number(item.program_start) - (Number(item.pre_buffer_min) || 0) * 60000;
        return Number.isFinite(start) && Date.now() >= start;
    },

    /** Take a deleted item out of what the page holds, so it stays gone until the next answer. */
    forget(key) {
        const [kind, id] = key.split(':');
        const keep = (x) => String(x.id) !== id;
        if (kind === 'recording' && this.data.recordings) this.data.recordings = this.data.recordings.filter(keep);
        if (kind === 'recording') this.app?.pages?.search?.forgetRecording?.(id);
        if (kind === 'schedule') {
            if (this.data.upcoming) this.data.upcoming = this.data.upcoming.filter(keep);
            if (this.data.recent) this.data.recent = this.data.recent.filter(keep);
        }
        if (kind === 'rule' && this.data.rules) this.data.rules = this.data.rules.filter(keep);
    },

    /** The notice of one deleted: two games between the same teams look alike once one has gone, so it is named, with its day (#564). */
    deletedText(id) {
        const item = (this.data.recordings || []).find(r => String(r.id) === String(id));
        return item && item.title ? `Recording deleted: ${[item.title, item.started_at && UI.date(item.started_at)].filter(Boolean).join(', ')}` : 'Recording deleted';
    },

    deleteRecording(id) {
        this.defer({ key: `recording:${id}`, message: this.deletedText(id), failText: 'Could not delete it',
            send: (options) => API.recordings.delete(id, options) });
    },

    /**
     * Delete a card's recordings: at once with Undo, but asking first when one is still being recorded (that stops it)
     * or when the card was put together by its title, which can hold more than was meant.
     */
    async deleteEntry(entry) {
        const live = entry.items.find(i => i.status === 'recording');
        if (live && !await PopUp.ask({ title: `Stop and delete ${entry.title}?`, meta: this.partLines(entry), yes: 'Stop and delete', no: 'Keep recording' })) return;
        if (!live && entry.kind === 'series' && !await this.askSeries([entry])) return;
        this.deleteRecordings(entry.items.map(i => i.id));
    },

    /** Each recording of a card, a line each, for a question about them. */
    partLines(entry) {
        if (entry.items.length < 2) return [];
        const names = this.partNames(entry);
        return entry.items.map((i, n) => [names[n], i.channel_name, i.status === 'recording' ? 'Recording now' : UI.date(i.started_at)].filter(Boolean).join(' · '));
    },
    askSeries(entries) {
        const n = entries.reduce((sum, x) => sum + (x.items.length || 1), 0);
        const series = entries.filter(x => x.kind === 'series');
        return PopUp.ask({ title: `Delete these ${n} recordings?`, meta: series.length === 1 ? [series[0].title, ...this.partLines(series[0])] : series.map(x => `${x.title} · ${this.cornerCount(x)}`),
            yes: `Delete ${n} recordings`, no: 'Keep them' });
    },

    /**
     * The chosen cards, with one Undo for all of them. One that started recording meanwhile is not sent, nor a recording
     * its card gained after it was chosen.
     */
    async deleteSelected() {
        const chosen = () => this.allEntries().filter(x => this.view.selected.has(x.key) && this.pickable(x))
            .map(x => this.only(x, this.view.selected.get(x.key))).filter(x => x.items.length || x.schedule);
        let entries = chosen();
        if (!entries.length) return;
        if (entries.some(x => x.kind === 'series')) {
            if (!await this.askSeries(entries)) return;
            entries = chosen(); // a refresh meanwhile may have taken some away
        }
        if (!entries.length) return;
        this.stopSelecting();
        this.deleteRecordings(entries.flatMap(x => x.items.map(i => i.id)), entries.filter(x => x.schedule).map(x => x.schedule.id));
    },

    /** Recordings, and bookings that were missed or failed (`problems`), gone together. */
    deleteRecordings(ids, problems = []) {
        const entries = [...ids.map(id => [`recording:${id}`, (options) => API.recordings.delete(id, options)]),
            ...problems.map(id => [`schedule:${id}`, (options) => API.recordings.deleteScheduled(id, options)])];
        const keys = entries.map(([key]) => key), near = this.neighbour(keys[keys.length - 1]);
        const message = keys.length > 1 ? `${keys.length} recordings deleted` : ids.length ? this.deletedText(ids[0]) : 'Recording deleted';
        for (const [key, send] of entries) this.pending.set(key, { key, failText: 'Could not delete it', send, committing: false, cancel: false });
        this.draw();
        UI.undoable(message, {
            undo: () => {
                for (const k of keys) { const entry = this.pending.get(k); if (entry && !entry.committing) this.pending.delete(k); }
                this.draw();
            },
            commit: async (ctl) => {
                await Promise.all(keys.map(k => this.commitPending(k, ctl, { refresh: false })));
                if (!(ctl.leaving ?? ctl.keepalive)) await this.refresh();
            },
            focus: { undo: () => this.controlOf(keys[0]), end: () => (near && this.buttonOf(...near)) || this.landing() }
        });
    },

    // Its recordings that have not started are cancelled by the server, but for those another rule wants (#547); anything recorded is kept.
    deleteRule(id, message) {
        this.defer({ key: `rule:${id}`, message, failText: 'Could not stop it',
            send: (options) => API.recordings.deleteRule(id, options) });
    },

    // 0207: a failed or missed schedule (an amber card): the server deletes it along
    // with its failed recordings and their files, so the library is refreshed as well.
    deleteProblem(id) {
        this.defer({ key: `schedule:${id}`, message: 'Failed recording deleted', failText: 'Could not delete it',
            send: (options) => API.recordings.deleteScheduled(id, options) });
    },

    // #417: a cancel or stop that found nothing left to cancel (409 `ended`, 410 `gone`): said plainly, not as an error.
    endedText(title) {
        return `${title ? `${title} had` : 'It had'} already ended, so there was nothing to cancel.`;
    },

    /** Whether a booking read again is still for the channel (its stable id first) and start it had. */
    sameAiring(now, was) {
        return String(now.source_id) === String(was.source_id) && Number(now.program_start) === Number(was.program_start)
            && (now.channel_stable_id && was.channel_stable_id ? String(now.channel_stable_id) === String(was.channel_stable_id)
                : String(now.channel_item_id) === String(was.channel_item_id));
    },

    // Cancel and Skip have Undo; stopping a recording in progress cannot be undone, so it asks first.
    // #417: both go to the cancel-only route, which never deletes. `shown`: the booking as its pop-up was opened with it, which
    // is what is cancelled: a refresh behind the pop-up may have brought it moved to another channel or airing.
    async cancelScheduled(id, { skip = false, shown = null } = {}) {
        const item = (this.data.upcoming || []).find(x => String(x.id) === String(id)) || shown, booking = shown || item || null;
        if (item && item.status === 'recording') {
            // It has begun, but on another channel or airing than its pop-up says: not the one the person means to stop.
            if (shown && shown.status !== 'recording' && !this.sameAiring(item, shown)) {
                UI.toast(API.recordings.notCancelled({ status: 409, code: 'moved' }, shown.title));
                await this.refresh();
                return;
            }
            if (!await PopUp.askStop(item.title)) return;
            try {
                await API.recordings.cancelScheduled(id);
            } catch (err) {
                if (!API.recordings.nothingToCancel(err)) {
                    UI.toast(UI.errorText(err, 'Could not stop the recording.'), { kind: 'error' });
                    return;
                }
                UI.toast(this.endedText(item.title));
            }
            await this.refresh();
            return;
        }
        this.defer({ key: `schedule:${id}`, message: skip ? `${item ? item.title : 'Recording'} skipped` : 'Recording cancelled', failText: 'Could not cancel it',
            send: (options) => API.recordings.cancelScheduled(id, { ...options, booking }), cancel: { id, title: item && item.title, booking } });
    }
});
