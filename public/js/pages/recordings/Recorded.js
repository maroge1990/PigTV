/**
 * The recorded programmes: Continue watching, the Library, a card's press and menu, choosing several, and the filter.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    /** Every card of the Library, before the filter. */
    allEntries() {
        const known = (list) => this.failed.scheduled ? [] : list;
        return this.entries(this.visible(this.data.recordings, 'recording'), known(this.visible(this.data.recent, 'schedule')));
    },
    entryOf(key) { return this.allEntries().find(x => x.key === key) || null; },

    drawRecorded() {
        const el = this.lists.recorded;
        if (!el) return;
        const inLibrary = this.view.section === 'recorded';
        const top = (html) => { if (this.actions && inLibrary) this.actions.innerHTML = html; };
        if (this.actions && !inLibrary) this.actions.innerHTML = '';
        if (this.failed.recordings) {
            top('');
            UI.setState(el, 'error', { title: 'The recorded programmes could not be loaded.', detail: 'Anything scheduled still records.' },
                { run: () => this.loadRecordings() });
            return;
        }
        if (this.data.recordings === null) { top(''); el.innerHTML = this.skeleton('cards'); return; }
        const all = this.allEntries();
        if (!all.length) {
            top('');
            UI.setState(el, 'empty', 'No recordings yet', { label: 'Open the TV Guide', run: () => this.openGuide(), primary: true }, { className: 'rec-empty' });
            return;
        }
        const shown = this.arrange(all), { selecting } = this.view;
        if (selecting) this.view.selected = new Map([...this.view.selected].filter(([key]) => shown.some(x => x.key === key && this.pickable(x))));
        const n = this.view.selected.size, filtered = this.isFiltered();
        const filter = `<button type="button" class="rec-pill" data-action="filter" data-id="filter" aria-haspopup="dialog">${UI.escape(this.filterWords())}</button>`;
        const choosing = `<button type="button" class="rec-pill" data-action="stop-selecting" data-id="cancel">Cancel</button>`
            + `<button type="button" class="rec-pill is-danger" data-action="delete-selected" data-id="delete"${n ? '' : ' disabled'}>Delete${n ? ` ${n}` : ''}</button>`;
        const tools = selecting ? choosing : filter;
        top(tools);

        const recordings = all.reduce((sum, x) => sum + x.items.filter(i => i.status !== 'failed').length, 0);
        const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
        const order = Object.fromEntries(RecordingsPage.SORTS)[this.view.filter.sort];
        const heading = selecting ? `${n} selected` : filtered ? 'Results' : 'Library';
        const note = filtered || selecting ? `${order} · ${plural(shown.length, filtered ? 'match' : 'title').replace('matchs', 'matches')}`
            : `${order} · ${plural(all.length, 'title')} · ${plural(recordings, 'recording')}`;
        el.innerHTML = (filtered || selecting ? '' : this.continuingHtml(all))
            + `<div class="rec-heading"><h3 id="library-heading" tabindex="-1"${selecting ? ' role="status"' : ''}>${heading}</h3><p class="rec-note pig-amount">${note}</p><span class="rec-heading-tools">${tools}</span></div>`
            + (shown.length ? `<div class="rec-grid">${shown.map(x => this.cardHtml(x)).join('')}</div>` : '<p class="rec-none" role="status">No matches</p>');
        this.attachMenus(el);
    },

    /** Part-watched recordings, newest first, in one row that moves sideways (on a phone: two, then the rest when asked). */
    continuingHtml(all) {
        const part = all.flatMap(x => x.items).filter(i => this.isPartWatched(i)).sort((a, b) => this.startOf(b) - this.startOf(a));
        if (!part.length) return '';
        const cards = part.map(i => this.cardHtml({ key: `continue:${i.id}`, kind: 'single', items: [i], title: i.title, at: this.startOf(i), schedule: null }, { continuing: true })).join('');
        return `<div class="rec-heading"><h3>Continue watching</h3><p class="rec-note rec-phone pig-amount">${part.length}</p></div>`
            + `<div class="rec-continue${this.view.allContinuing ? ' is-all' : ''}">${cards}</div>`
            + (part.length > 2 && !this.view.allContinuing ? `<button type="button" class="rec-pill rec-see-all rec-phone" data-action="all-continuing" data-id="all">See all ${part.length}</button>` : '');
    },

    attachMenus(el) {
        el.querySelectorAll('[data-action="more"]').forEach(btn => {
            UI.menu.attach(btn, () => this.menuItems(btn.dataset.id), {
                label: btn.getAttribute('aria-label'),
                onClose: () => { if (this._drawWanted) this.draw(); }
            });
        });
    },

    /** The Continue watching row moves with a mouse wheel and by dragging it, beside the browser's own ways. */
    watchContinuing() {
        const el = this.lists.recorded;
        if (!el || !el.addEventListener) return;
        const rowOf = (e) => e.target && e.target.closest ? e.target.closest('.rec-continue') : null;
        el.addEventListener('wheel', (e) => {
            const row = rowOf(e);
            // a wheel moves in steps; a trackpad's small moves go to the page, which also takes over at the row's ends
            if (!row || e.deltaX || e.shiftKey || !(e.deltaMode === 1 || Math.abs(e.deltaY) >= 100)) return;
            const end = row.scrollWidth - row.clientWidth;
            if (e.deltaY < 0 ? row.scrollLeft <= 0 : row.scrollLeft >= end - 1) return;
            e.preventDefault();
            row.scrollLeft += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
        }, { passive: false });
        let drag = null;
        el.addEventListener('pointerdown', (e) => {
            const row = e.pointerType === 'mouse' && e.button === 0 && rowOf(e);
            drag = row ? { row, x: e.clientX, from: row.scrollLeft, moved: false } : null;
        });
        document.addEventListener('pointermove', (e) => {
            if (!drag || !e.buttons) return;
            const by = e.clientX - drag.x;
            if (Math.abs(by) > 6) drag.moved = true;
            if (drag.moved) drag.row.scrollLeft = drag.from - by;
        });
        // The click that ends a drag is not a press on the card under it.
        el.addEventListener('click', (e) => { if (drag && drag.moved) { e.stopPropagation(); e.preventDefault(); } drag = null; }, true);
    },

    // ---- cards ----------------------------------------------------------------

    /** What a card shows of a row (a recording or a booking), for the card and its pop-up's heading. */
    look(row) {
        const teams = Array.isArray(row.teams) && row.teams.length === 2 ? row.teams : null;
        return { teams, followed: teams ? this.followedSides(row) : [], league: row.league, sport: row.sport, title: row.title,
            from: row.league ? this.leagueName(row.league) : row.channel_name || '', image: teams ? null : row.image || row.channel_logo || null };
    },

    cardHtml(entry, { continuing = false, home = false } = {}) {
        this.drawn.set(entry.key, entry.items.map(i => i.id));
        const face = this.faceOf(entry), look = this.look(face), { kind } = entry;
        const when = UI.dateTime(entry.at);
        const corner = this.cornerOf(entry);
        const percent = kind === 'problem' ? null : this.percentOfEntry(entry);
        const label = [entry.title, look.from, corner.text, when, kind === 'single' ? this.missingText(face) : '', percent === 100 ? 'watched' : percent ? `${percent}% watched` : ''].filter(Boolean).join(', ');
        const { selected } = this.view, selecting = this.view.selecting && !home;
        const pick = selecting && this.pickable(entry);
        return GameCard.html({ ...look, key: entry.key, label, corner, percent, sub: kind === 'single' ? [this.missingShort(face), when].filter(Boolean).join(' · ') : kind === 'problem' ? when : '',
            action: pick ? 'pick' : selecting ? 'none' : 'open', picked: pick ? selected.has(entry.key) : undefined,
            more: selecting || kind === 'problem' ? null : `More for ${entry.title}${continuing ? ', continue watching' : ''}` });
    },

    /** The words at a card's top right. */
    cornerOf(entry) {
        const face = this.faceOf(entry);
        if (entry.kind === 'problem') return { text: this.statusLabel(face.status), tone: 'warn' };
        if (this.isRecording(entry)) return { text: 'Recording', tone: 'recording' };
        if (entry.kind === 'parts') return { text: `${entry.items.length} parts` };
        if (entry.kind === 'series') return { text: `${new Set(entry.items.map(i => this.episodeOf(i))).size} episodes` };
        return { text: face.status === 'completed' ? this.lengthOf(face) : this.statusLabel(face.status) };
    },

    /** "2 h 40 min" */
    minutesText(seconds) {
        const minutes = Math.max(1, Math.round((Number(seconds) || 0) / 60)), h = Math.floor(minutes / 60), m = minutes % 60;
        return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ');
    },
    lengthOf(item) { return Number(item.duration_sec) > 0 ? this.minutesText(item.duration_sec) : ''; },

    /** #554: what a recording that changed format lacks, here or everywhere (docs/CLIENT-CONTRACT.md). Gaps, before it, are not shown. */
    formatText(item) {
        const said = item.status === 'completed' && /The recording (went|may have gone) on in another format.*/.exec(item.error || '');
        return said ? said[0] : '';
    },

    /** What is missing from a recording, in words; '' for a whole one. */
    missingText(item) {
        if (!item.is_partial) return this.formatText(item);
        const minutes = Math.round((Number(item.missed_start_ms) || 0) / 60000);
        return item.missed_start_ms > 30000 ? `Missing the first ${minutes || 1} ${minutes > 1 ? 'minutes' : 'minute'}` : 'Stopped before the programme ended';
    },

    /** The same for a card: "12 min missing", "Cut short". */
    missingShort(item) {
        if (!item.is_partial) return this.formatText(item) ? 'Changed format' : '';
        return item.missed_start_ms > 30000 ? `${Math.round(item.missed_start_ms / 60000) || 1} min missing` : 'Cut short';
    },

    /** The heading of a pop-up about a row. */
    popUpHead(row, meta) {
        const look = this.look(row), badge = (t) => SportView.badge(t.name, t.logo, 32, row.league);
        return { title: row.title, meta, background: GameCard.background(look),
            badges: look.teams ? look.teams.map(badge).join('') : look.image ? `<img class="popup-image" src="${UI.escape(look.image)}" alt="">` : '' };
    },

    // ---- a card's press --------------------------------------------------------

    openEntry(key) {
        const [kind, id] = String(key).split(':');
        if (kind === 'continue') {
            const item = (this.data.recordings || []).find(r => String(r.id) === id);
            if (item) this.openRecording(item);
            return;
        }
        const entry = this.entryOf(key);
        if (!entry) return;
        if (entry.kind === 'problem') this.openProblem(entry);
        else if (entry.items.length > 1) this.openGroup(entry);
        else this.openRecording(entry.items[0]);
    },

    /** Play it: from the start, or asking where first when it was part watched or is still recording. */
    openRecording(item) {
        if (item.status === 'recording') {
            const watch = (live) => this.play(item.id, { watch: true, live });
            this.popUp({ ...this.popUpHead(item, [`${this.look(item).from} · Recording now`, this.missingText(item)]), rows: [
                item.watch_live && { label: 'Watch from start', run: () => watch(false) },
                item.watch_live && { label: 'Watch from live', run: () => watch(true) },
                !item.watch_live && { label: 'Delete', danger: true, run: () => this.deleteEntry(this.entries([item])[0]) }
            ] });
            return undefined;
        }
        if (item.status !== 'completed') return undefined;
        return this.play(item.id);
    },

    /** The parts of a game or the episodes of a series, at the right. */
    openGroup(entry) {
        const names = this.partNames(entry), face = this.faceOf(entry);
        this.popUp({ side: true, ...this.popUpHead(face, `${this.look(face).from} · ${entry.kind === 'series' ? this.cornerCount(entry) : `${entry.items.length} parts`}`),
            rows: entry.items.map((item, i) => {
                const percent = this.percentOf(item), part = this.isPartWatched(item);
                const live = item.status === 'recording';
                return { label: names[i], dim: percent === 100, percent: part ? percent : 0,
                    sub: [UI.date(item.started_at), part ? `${this.minutesText(item.position_sec)} of ${this.lengthOf(item)}` : live ? '' : this.lengthOf(item), this.missingText(item)].filter(Boolean).join(' · '),
                    value: live ? 'Recording' : percent ? '' : 'Unwatched', fresh: true, run: () => this.openRecording(item),
                    more: () => this.menuItems(`continue:${item.id}`, { several: false }) };
            }) });
    },
    cornerCount(entry) { return `${new Set(entry.items.map(i => this.episodeOf(i))).size} episodes`; },

    openProblem(entry) {
        const row = entry.row, start = entry.schedule ? row.program_start : row.started_at;
        this.popUp({ ...this.popUpHead(row, [[row.channel_name, UI.dateTime(start)].filter(Boolean).join(' · '), row.error]),
            rows: [{ label: 'Delete', danger: true, run: () => entry.schedule ? this.deleteProblem(row.id) : this.deleteRecording(row.id) }] });
    },

    /** What the ⋯ menu of a card, or of one recording in its pop-up (`several` false), offers; on Sport's home (`home`) only what is about watching it. */
    menuItems(key, { home = false, several = !home } = {}) {
        const [kind, id] = String(key).split(':');
        const one = kind === 'continue' ? (this.data.recordings || []).find(r => String(r.id) === id) : null;
        const entry = one ? this.entries([one])[0] : this.entryOf(key);
        if (!entry || entry.kind === 'problem') return [];
        const seen = this.drawn.get(entry.key), item = entry.items.length === 1 ? entry.items[0] : null;
        const done = entry.items.filter(i => i.status === 'completed');
        const rows = [];
        if (item && this.isPartWatched(item)) rows.push({ label: 'Start again', run: () => this.play(item.id, { from: 0 }) });
        if (done.length) {
            const watched = done.every(i => i.watched);
            rows.push({ label: watched ? 'Unwatched' : 'Watched', run: () => this.setWatched(done, !watched) });
        }
        if (!home && item && item.status === 'completed') {
            const changed = this.formatText(item);
            if (changed) rows.push({ label: 'What is missing', run: () => this.popUp({ ...this.popUpHead(item, [changed]), rows: [{ label: 'Play', run: () => this.play(item.id) }] }) });
            // #554: a player shows only one format of a .ts, so its parts are downloaded one by one.
            const parts = item.segment_original ? JSON.parse(item.segment_parts || '[]') : [];
            if (!parts.length || item.segment_original !== item.file_path) rows.push({ label: 'Download', href: API.recordings.downloadUrl(item.id), download: true });
            parts.forEach((part, i) => rows.push({ label: `Download part ${i + 1}, from ${this.formatClock(part.startSec)}`, href: API.recordings.partUrl(item.id, i + 1), download: true }));
            // #62: as the Apple app's Find breaks; not while a search runs, and not where this image has no detector.
            if (!['running', 'pending', 'unavailable'].includes(item.ad_detect_status)) {
                const label = item.ad_detect_status === 'failed' ? 'Retry finding breaks' : (item.ad_detect_status === 'done' ? 'Find breaks again' : 'Find breaks');
                rows.push({ label, run: () => this.findBreaks(item.id) });
            }
        }
        rows.push({ label: 'Delete', run: () => this.deleteEntry(one ? entry : this.only(entry, seen)), danger: true });
        if (several) rows.push({ label: 'Select several', run: () => this.startSelecting(kind === 'continue' ? null : key, seen) });
        return rows;
    },

    async setWatched(items, watched) {
        try {
            // #564: the flag alone, so the place kept for Resume stays (C-M recordingWatchedFlag)
            await Promise.all(items.map(i => API.recordings.setPosition(i.id, undefined, watched)));
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not change it.'), { kind: 'error' });
        }
        await this.refresh();
    },

    // ---- choosing several ------------------------------------------------------

    // A card is a game or a title, so a refresh can add a recording to it: only those the person saw on it are deleted.
    only(entry, ids = []) { return { ...entry, items: entry.items.filter(i => ids.includes(i.id)) }; },

    /** Not one with a part still recording: stopping that asks first. */
    pickable(entry) { return !this.isRecording(entry); },

    startSelecting(key, seen = this.drawn.get(key)) {
        this.view.selecting = true;
        this.view.selected = new Map();
        const entry = key && this.entryOf(key);
        if (entry && this.pickable(entry)) this.view.selected.set(key, seen || []);
        this.draw();
        const at = this.buttonOf('pick', key) || this.buttonOf('stop-selecting', 'cancel');
        if (at && at.focus) at.focus({ preventScroll: true });
    },
    stopSelecting() { this.view.selecting = false; this.view.selected = new Map(); },
    togglePicked(key) {
        const { selected } = this.view;
        if (selected.has(key)) selected.delete(key); else selected.set(key, this.drawn.get(key) || []);
        this.draw();
    },

    // ---- the filter ------------------------------------------------------------

    /** The filter button's words: "All · Filter", or what is chosen. */
    filterWords() {
        const f = this.view.filter;
        const names = { type: { sport: 'Sport', tv: 'TV' }[f.type], status: { new: 'Unwatched', progress: 'In progress', watched: 'Watched' }[f.status],
            sport: f.sport, league: this.leagueName(f.league), team: f.team };
        const chosen = Object.keys(names).filter(k => f[k] !== 'all').map(k => names[k]);
        return `${chosen.length ? (chosen.length > 2 ? `${chosen.length} chosen` : chosen.join(' · ')) : 'All'} · Filter`;
    },

    /** The filter's panel: a row for each thing to choose by, its choices in its place; the page behind follows at once. */
    openFilter() {
        const f = this.view.filter;
        let panel = null;
        const apply = (patch) => {
            Object.assign(f, patch);
            if ('sport' in patch) Object.assign(f, { league: 'all', team: 'all' });
            if ('league' in patch) f.team = 'all';
            this.drawRecorded();
        };
        const main = (focus = 0) => {
            const rows = this.filterRows(this.allEntries()), n = this.arrange(this.allEntries()).length;
            const valueOf = (r) => (r.options.find(([v]) => v === f[r.id]) || ['', ''])[1];
            const spec = { title: 'Filter recordings', meta: `${n} ${n === 1 ? 'match' : 'matches'}`, side: true, rows: [
                ...rows.map((r, i) => ({ label: r.label, value: `${valueOf(r)} ›`, stay: true, run: () => choices(r, i) })),
                { label: 'Reset filters', stay: true, run: () => { apply({ ...RecordingsPage.NO_FILTER }); main(0); } }
            ] };
            if (panel) panel.update(spec, { focus }); else panel = this.popUp(spec);
        };
        const choices = (row, at) => panel.update({ title: row.label, meta: '', rows: row.options.map(([value, words]) => (
            { label: words, checked: f[row.id] === value, stay: true, run: () => { apply({ [row.id]: value }); main(at); } })) },
        { focus: Math.max(0, row.options.findIndex(([v]) => v === f[row.id])) });
        main();
        // The page was drawn while the panel was open, so its button is a new one.
        this._popUp.el.addEventListener('close', () => { const b = this.buttonOf('filter', 'filter'); if (b && b.focus) b.focus({ preventScroll: true }); });
    },

    // ---- commercial breaks -----------------------------------------------------

    /** H:MM:SS */
    formatClock(sec) {
        const total = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    },

    /** #62: look for commercial breaks now (or again); a notice says how it ended. */
    async findBreaks(id) {
        try {
            await API.recordings.detectAds(id);
            (this._breaksAsked ||= new Set()).add(String(id));
            UI.toast('Looking for commercial breaks. This can take a few minutes.');
            await this.refresh();
            this.startBreaksWatch();
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not start looking for breaks.'), { kind: 'error' });
        }
    },

    /** The searches this page asked for that have ended since: said once each. */
    tellBreaksDone() {
        for (const id of [...(this._breaksAsked || [])]) {
            const item = (this.data.recordings || []).find(r => String(r.id) === id);
            if (item && ['running', 'pending'].includes(item.ad_detect_status)) continue;
            this._breaksAsked.delete(id);
            if (!item) continue;
            if (item.ad_detect_status === 'done') UI.toast(`Breaks found in ${item.title}.`);
            else UI.toast(`Could not find the breaks in ${item.title}.${item.ad_detect_error ? ` ${item.ad_detect_error}` : ''}`, { kind: 'error' });
        }
    },

    startBreaksWatch() {
        if (this._breaksTimer) clearInterval(this._breaksTimer);
        this._breaksTimer = setInterval(async () => {
            // Only refresh while this page is actually on screen, in a visible tab (#239).
            if (document.hidden || (this.lists.recorded && this.lists.recorded.offsetParent === null)) return;
            await this.refresh();
            this.tellBreaksDone();
            const stillGoing = (this.data.recordings || []).some(r => ['running', 'pending'].includes(r.ad_detect_status));
            if (!stillGoing) {
                clearInterval(this._breaksTimer);
                this._breaksTimer = null;
            }
        }, 4000);
    },

    /** Resume watching after a page load if the server is still looking for breaks in something. */
    resumeBreaksWatchIfNeeded() {
        if ((this.data.recordings || []).some(r => ['running', 'pending'].includes(r.ad_detect_status))) this.startBreaksWatch();
    },

    statusLabel(status) {
        const labels = { scheduled: 'Scheduled', waiting: 'Waiting', recording: 'Recording', completed: 'Recorded', failed: 'Failed',
            cancelled: 'Cancelled', cancelling: 'Cancelling…', missed: 'Missed' };
        return labels[status] || status;
    }
});
