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
            focus: { undo: () => this.controlOf(key), end: () => (near && this.controlOf(near)) || this.landingOf(key) }
        });
    },

    /** The list a key's item is drawn in. */
    listOf(key) {
        const [kind, id] = key.split(':');
        if (kind === 'recording') return { el: this.recordingsList, section: 'recorded', items: this.visible(this.data.recordings, 'recording') };
        if (kind === 'rule') return { el: this.rulesList, section: 'rules', items: this.visible(this.data.rules, 'rule'), attr: 'data-rule-id' };
        const recent = (this.data.recent || []).some(x => String(x.id) === id);
        return recent ? { el: this.recentProblemsList, section: 'problems', items: this.visible(this.data.recent, 'schedule') }
            : { el: this.scheduledList, section: 'scheduled', items: this.visible(this.data.upcoming, 'schedule') };
    },

    /** The key of the item after this one in its list (else the one before), for focus once it has gone. */
    neighbour(key) {
        const [kind, id] = key.split(':');
        const { items } = this.listOf(key);
        const i = items.findIndex(x => String(x.id) === id);
        if (i < 0) return null;
        const other = items[i + 1] || items[i - 1];
        return other ? `${kind}:${other.id}` : null;
    },

    /** An item's main control (its first button), when it is drawn. */
    controlOf(key) {
        const id = key.split(':')[1];
        const { el, attr = 'data-id' } = this.listOf(key);
        return el && el.querySelector ? el.querySelector(`[${attr}="${id}"] button`) : null;
    },

    /** Where focus goes when a list has nothing left to focus: the action of its empty block, else its heading. */
    landingOf(key) {
        const { el, section } = this.listOf(key);
        const action = el && el.querySelector ? el.querySelector('.state-block-action') : null;
        if (action) return action;
        const heading = typeof document !== 'undefined' && document.getElementById ? document.getElementById(`${section}-heading`) : null;
        const shown = heading && heading.closest ? heading.closest('section') : null;
        if (!heading || (shown && shown.hidden)) return null;
        if (heading.getAttribute && heading.getAttribute('tabindex') === null) heading.setAttribute('tabindex', '-1');
        return heading;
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
            if (started) {
                ctl.dispatched?.();
                this.pending.delete(key);
                this.draw();
                UI.toast(`${entry.title ? `${entry.title} has` : 'It has'} started recording, so it was not cancelled. Use Stop to end it.`);
                return;
            }
        }
        // #417: a cancel goes to the cancel-only route (POST), never the DELETE: one that failed or was missed during the
        // Undo would otherwise be deleted with its failed recordings and their files. Only deletes send the DELETE.
        const request = entry.send({ keepalive: true });
        ctl.dispatched?.();
        try {
            await request;
        } catch (err) {
            this.pending.delete(key);
            this.draw();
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
        if (!item) return false;
        const start = Number(item.program_start) - (Number(item.pre_buffer_min) || 0) * 60000;
        return Number.isFinite(start) && Date.now() >= start;
    },

    /** Take a deleted item out of what the page holds, so it stays gone until the next answer. */
    forget(key) {
        const [kind, id] = key.split(':');
        const keep = (x) => String(x.id) !== id;
        if (kind === 'recording' && this.data.recordings) this.recordings = this.data.recordings = this.data.recordings.filter(keep);
        if (kind === 'schedule') {
            if (this.data.upcoming) this.data.upcoming = this.data.upcoming.filter(keep);
            if (this.data.recent) this.data.recent = this.data.recent.filter(keep);
        }
        if (kind === 'rule' && this.data.rules) this.data.rules = this.data.rules.filter(keep);
    },

    deleteRecording(id) {
        this.defer({ key: `recording:${id}`, message: 'Recording deleted', failText: 'Could not delete it',
            send: (options) => API.recordings.delete(id, options) });
    },

    /**
     * #62: delete the ticked recordings with one confirmation and one 10-second Undo for all of them, like a single
     * delete. A recording in progress is never ticked (nor sent here if it started meanwhile); Stop ends it.
     */
    deleteSelected() {
        const byId = new Map((this.data.recordings || []).map(r => [String(r.id), r]));
        const ids = this.selectedIds().filter(id => byId.get(id) && this.pickable(byId.get(id)));
        if (!ids.length) return;
        if (!confirm(ids.length === 1 ? 'Delete this recording?' : `Delete these ${ids.length} recordings?`)) return;
        this.view.selecting = false;
        this.view.selected = new Set();
        this.deleteRecordings(ids);
    },

    deleteRecordings(ids) {
        const keys = ids.map(id => `recording:${id}`);
        const near = this.neighbour(keys[keys.length - 1]);
        ids.forEach((id, i) => this.pending.set(keys[i], { key: keys[i], failText: 'Could not delete it', send: (options) => API.recordings.delete(id, options), committing: false, cancel: false }));
        this.draw();
        const survivor = () => { const k = near && !this.pending.has(near) ? near : null; return k ? this.controlOf(k) : null; };
        UI.undoable(ids.length === 1 ? 'Recording deleted' : `${ids.length} recordings deleted`, {
            undo: () => {
                for (const k of keys) { const entry = this.pending.get(k); if (entry && !entry.committing) this.pending.delete(k); }
                this.draw();
            },
            commit: async (ctl) => {
                await Promise.all(keys.map(k => this.commitPending(k, ctl, { refresh: false })));
                if (!(ctl.leaving ?? ctl.keepalive)) await this.refresh();
            },
            focus: { undo: () => this.controlOf(keys[0]), end: () => survivor() || this.landingOf(keys[0]) }
        });
    },

    // Its recordings that have not started are cancelled by the server, but for those another rule wants (#547); anything recorded is kept.
    deleteRule(id) {
        // #276 (C12): say what else goes with it, from the count the row shows.
        const rule = (this.data.rules || []).find(x => String(x.id) === String(id));
        const n = Number(rule && rule.upcoming) || 0;
        const message = n > 0 ? `Rule deleted. Its ${n} scheduled ${n === 1 ? 'recording is' : 'recordings are'} cancelled, unless another rule wants ${n === 1 ? 'it' : 'them'}.` : 'Rule deleted';
        this.defer({ key: `rule:${id}`, message, failText: 'Could not delete the rule',
            send: (options) => API.recordings.deleteRule(id, options) });
    },

    // 0207: a failed or missed schedule from "Recent problems": the server deletes it along
    // with its failed recordings and their files, so the library is refreshed as well.
    deleteProblem(id) {
        this.defer({ key: `schedule:${id}`, message: 'Failed recording deleted', failText: 'Could not delete it',
            send: (options) => API.recordings.deleteScheduled(id, options) });
    },

    // #417: a cancel or stop that found nothing left to cancel (409 `ended`, 410 `gone`): said plainly, not as an error.
    endedText(title) {
        return `${title ? `${title} had` : 'It had'} already ended, so there was nothing to cancel.`;
    },

    // Cancel has Undo; Stop on a recording in progress cannot be undone, so it still asks first.
    // #417: both go to the cancel-only route, which never deletes.
    async cancelScheduled(id) {
        const item = (this.data.upcoming || []).find(x => String(x.id) === String(id));
        if (item && item.status === 'recording') {
            if (!confirm('Stop this recording now? It cannot be resumed.')) return;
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
        this.defer({ key: `schedule:${id}`, message: 'Recording cancelled', failText: 'Could not cancel it',
            send: (options) => API.recordings.cancelScheduled(id, options), cancel: { id, title: item && item.title } });
    }
});
