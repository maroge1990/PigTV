/**
 * Record marks, and which booking belongs to which programme.
 * One part of EpgGuide (components/EpgGuide.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(EpgGuide.prototype, {
    /** Put the record marks right on the cells on screen, after the schedules changed (no redraw of the grid). */
    syncRecordingMarks() {
        window.app?.pages?.search?.redraw?.(); // its rows have the ring too (#574)
        if (!this.container) return;
        for (const cell of this.container.querySelectorAll('.epg-program[data-start]')) {
            const row = cell.dataset.sourceId && cell.dataset.channelId
                ? this.scheduleFor(cell.dataset.sourceId, cell.dataset.channelId, Date.parse(cell.dataset.start), cell.dataset.stableId, cell.dataset.title, cell.dataset.guideId) : null;
            const title = cell.querySelector('.epg-program-title');
            if (title) title.innerHTML = EpgGuide.recordingMarkHtml(row) + UI.escape(cell.dataset.title || 'Unknown');
            cell.setAttribute('aria-label', EpgGuide.cellLabel(cell.dataset.title, Date.parse(cell.dataset.start), Date.parse(cell.dataset.stop), row));
        }
    },

    /** The active schedule for this airing (same channel, same start), or null. `startMs` in ms. */
    scheduleFor(sourceId, channelId, startMs, stableId = null, title = null, guideId = null) {
        return (this.schedules || []).find((row) => this.isBooking(row, sourceId, channelId, startMs, stableId, title, guideId)) || null;
    },

    /**
     * Whether `row` books this airing. A row with a stable id is matched by that alone (as SportsPage.rowOnChannel): its
     * list position may be another channel's since a reorder.
     */
    isBooking(row, sourceId, channelId, startMs, stableId, title, guideId = null) {
        if (String(row.source_id) !== String(sourceId) || !(Math.abs(Number(row.program_start) - Number(startMs)) < 60000)) return false;
        const same = row.channel_stable_id ? String(row.channel_stable_id) === String(stableId || '') : String(row.channel_item_id) === String(channelId);
        if (!same) return false;
        // Two listings under a minute apart on one channel: the one that starts exactly when the booking does is it.
        if (Number(row.program_start) !== Number(startMs) && this.listedAt(row, channelId, Number(row.program_start))) return false;
        return !row.channel_stable_id || this.bookedHere(row, channelId, title, guideId);
    },

    /** Whether the listing `channelId` of `row`'s channel has a programme starting exactly at `ms`. */
    listedAt(row, channelId, ms) {
        // a channel without a stable id is found by its place in the list, as its booking is (#564)
        const listings = row.channel_stable_id ? (this.byIdentity && this.byIdentity.get(`${row.source_id}:${row.channel_stable_id}`)) || []
            : (this.rows || []).filter((l) => String(l.sourceId) === String(row.source_id));
        return listings.some((l) => String(l.id) === String(channelId) && (l.programmes || []).some((p) => p.startMs === ms));
    },

    /**
     * One stream can be listed twice under different guide ids, so its two rows show different programmes at one time: whether
     * `row`, a booking on that stream, is for the programme `title` of the listing `channelId`. The guide id it was made on
     * decides while that is listed, else the programme it names when only one listing has it. When neither says, it is not (no
     * Cancel on a guess): its list position may be the other listing's since a reorder.
     */
    bookedHere(row, channelId, title, guideId = null) {
        const listings = (this.byIdentity && this.byIdentity.get(`${row.source_id}:${row.channel_stable_id}`)) || [];
        const mine = listings.find((l) => String(l.id) === String(channelId) && (!guideId || l.tvgId === guideId));
        const here = guideId || (mine && mine.tvgId) || null;
        if (row.guide_id && (here === row.guide_id || listings.some((l) => l.tvgId === row.guide_id))) return here === row.guide_id;
        const at = Number(row.program_start);
        const others = listings.filter((l) => (l.tvgId || null) !== here)
            .map((l) => (l.programmes || []).find((p) => Math.abs(p.startMs - at) < 60000)).filter(Boolean);
        if (!others.length) return true;
        const names = (t) => String(t || '') === String(row.title || '');
        return names(title) && !others.some((p) => names(p.title));
    },

    /** Read the recordings that are scheduled or running (a failure keeps what was known). */
    async loadSchedules() {
        try {
            const rows = await API.recordings.getScheduledWithRecent();
            this.schedules = (Array.isArray(rows) ? rows : []).filter((r) => EpgGuide.isActiveSchedule(r) && !this.cancelled.has(r.id));
        } catch (err) {
            return false;
        }
        return true;
    },

    /** Whether a series rule for this programme's title on its channel is on; null when the rules cannot be read. */
    async hasSeriesRule(data) {
        const name = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
        let rules;
        try { rules = await API.recordings.getRules(); } catch { return null; }
        if (!Array.isArray(rules)) return null;
        return rules.some((r) => r.kind === 'series' && r.enabled !== false && name(r.match) === name(data.title)
            && String(r.sourceId) === String(data.sourceId)
            && (r.stableId && data.stableId ? String(r.stableId) === String(data.stableId) : String(r.channelId) === String(data.channelId)));
    },

    airingOf(data) {
        return { sourceId: data.sourceId, channelItemId: data.channelId, stableId: data.stableId, programStart: new Date(data.start).getTime() };
    },

    /** A programme about to be recorded whose cancel still waits for its Undo: undone. -> the booking put back, or null. */
    keepBooking(data) {
        return UI.keepBooking(this.airingOf(data));
    },

    /** A booking put back keeps its own minutes, but for those typed when it was asked for again. */
    async changeKept(kept, typed) {
        if (!kept || !typed || !Object.keys(typed).length) return;
        try { await API.recordings.updateScheduled(kept.id, typed); }
        catch (err) { UI.toast(UI.errorText(err, 'Could not change its minutes.'), { kind: 'error' }); }
    },

    /**
     * Schedule a DVR recording for an EPG program; false when it could not be (the window stays, with what was chosen).
     */
    async scheduleRecording(data) {
        const kept = await this.keepBooking(data);
        try {
            const made = await API.recordings.schedule({
                sourceId: parseInt(data.sourceId),
                channelItemId: data.channelId,
                ...(data.stableId ? { stableId: data.stableId } : {}),
                ...(data.guideId ? { guideId: data.guideId } : {}),
                channelName: data.channelName,
                channelLogo: data.channelLogo,
                title: data.title,
                description: data.description,
                programStart: new Date(data.start).getTime(),
                programEnd: new Date(data.stop).getTime(),
                preBufferMin: data.preBufferMin,
                postBufferMin: data.postBufferMin
            });

            if (kept && made?.id === kept.id) await this.changeKept(kept, data.typed);

            // #12: a clash is said now, not discovered when a recording waits or is missed.
            const clashes = Array.isArray(made?.conflictsWith) ? made.conflictsWith.length : 0;
            const message = clashes
                ? `Recording scheduled: ${data.title}. It clashes with ${clashes} other recording${clashes === 1 ? '' : 's'} (see Recordings): one will wait or be missed.`
                : `Recording scheduled: ${data.title}`;
            UI.toast(message);
            return true;
        } catch (err) {
            console.error('Failed to schedule recording:', err);
            UI.toast(UI.errorText(err, 'Could not schedule the recording.'), { kind: 'error' });
            return false;
        }
    }
});

Object.assign(EpgGuide, {
    /** The schedules that still matter to the guide: waiting to start, or recording now. */
    isActiveSchedule(row) {
        return !!row && ['scheduled', 'waiting', 'recording'].includes(row.status);
    },

    /** What a schedule row says about its programme, for people and for assistive technology. */
    recordingText(row) {
        return row && row.status === 'recording' ? 'Recording now' : 'Recording scheduled';
    },

    /** #62: the record mark on a guide cell; none when the programme is not scheduled. It has a text alternative. */
    recordingMarkHtml(row) {
        if (!row) return '';
        const text = EpgGuide.recordingText(row);
        return `<span class="epg-rec-mark${row.status === 'recording' ? ' recording-now' : ''}" role="img" aria-label="${text}" title="${text}"></span>`;
    }
});
