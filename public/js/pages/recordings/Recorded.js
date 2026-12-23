/**
 * The finished recordings: search, sort, select, their cards and menu.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    drawRecorded() {
        const el = this.recordingsList;
        if (!el) return;
        const put = (node, html) => { if (node) node.innerHTML = html; };
        if (this.recordedFoot) this.recordedFoot.hidden = true;
        this.recordedSection?.classList?.toggle('is-empty', false);
        if (this.failed.recordings) {
            put(this.recordedCount, '');
            UI.setState(el, 'error', { title: 'The recorded programmes could not be loaded.', detail: 'Anything scheduled still records.' },
                { run: () => this.loadRecordings() });
            return;
        }
        if (this.data.recordings === null) {
            put(this.recordedCount, '<span class="rec-loading-text" role="status">Loading recordings…</span>');
            el.innerHTML = this.skeleton('tiles');
            return;
        }
        const items = this.visible(this.data.recordings, 'recording');
        if (!items.length) {
            put(this.recordedCount, '');
            this.recordedSection?.classList?.toggle('is-empty', true);
            UI.setState(el, 'empty', { title: 'No recordings yet', detail: 'Programmes you record appear here, ready to play. Find one in the TV Guide and choose Record.' },
                { label: 'Open the TV Guide', run: () => this.openGuide(), primary: true }, { className: 'rec-empty' });
            return;
        }
        const shown = this.arrange(items);
        const filtering = this.view.query.trim() !== '';
        put(this.recordedCount, filtering
            ? `<span class="pig-amount">${shown.length}</span> of <span class="pig-amount">${items.length}</span>`
            : `<span class="pig-amount">${items.length}</span> ${items.length === 1 ? 'programme' : 'programmes'}`);
        const primary = this.primaryId(items);
        const body = shown.length
            ? `<div class="rec-grid">${shown.map(item => this.tileHtml(item, primary)).join('')}</div>`
            : `<p class="rec-none" role="status">No recording matches “${UI.escape(this.view.query.trim())}”. <button type="button" class="btn btn-secondary" data-action="clear-search" data-id="q">Clear search</button></p>`;
        el.innerHTML = this.toolsHtml() + body;
        const search = el.querySelectorAll('[data-action="search"]')[0];
        if (search) search.addEventListener('input', () => {
            this.view.query = search.value;
            this.drawRecorded();
            const again = el.querySelectorAll('[data-action="search"]')[0];
            if (again && again.focus) { again.focus({ preventScroll: true }); if (again.setSelectionRange) again.setSelectionRange(again.value.length, again.value.length); }
        });
        el.querySelectorAll('[data-action="clear-search"]').forEach(btn => {
            btn.addEventListener('click', () => {
                this.view.query = '';
                this.drawRecorded();
                const again = el.querySelectorAll('[data-action="search"]')[0];
                if (again && again.focus) again.focus({ preventScroll: true });
            });
        });
        const sort = el.querySelectorAll('[data-action="sort"]')[0];
        if (sort) sort.addEventListener('change', () => {
            this.view.sort = sort.value;
            this.drawRecorded();
            const again = el.querySelectorAll('[data-action="sort"]')[0];
            if (again && again.focus) again.focus({ preventScroll: true });
        });
        const back = (action, id) => {
            const again = [...el.querySelectorAll(`[data-action="${action}"]`)].find(x => x.dataset.id === id);
            if (again && again.focus) again.focus({ preventScroll: true });
        };
        el.querySelectorAll('[data-action="select-mode"]').forEach(btn => btn.addEventListener('click', () => {
            this.view.selecting = !this.view.selecting;
            this.view.selected = new Set();
            this.drawRecorded();
            back('select-mode', 'select');
        }));
        el.querySelectorAll('[data-action="select-all"]').forEach(btn => btn.addEventListener('click', () => {
            const ids = this.selectableIds();
            const every = ids.length > 0 && this.selectedIds().length === ids.length;
            this.view.selected = new Set(every ? [] : ids);
            this.drawRecorded();
            back('select-all', 'all');
        }));
        el.querySelectorAll('[data-action="pick"]').forEach(box => box.addEventListener('change', () => {
            if (box.checked) this.view.selected.add(String(box.dataset.id)); else this.view.selected.delete(String(box.dataset.id));
            this.drawRecorded();
            back('pick', box.dataset.id);
        }));
        el.querySelectorAll('[data-action="delete-selected"]').forEach(btn => btn.addEventListener('click', () => this.deleteSelected()));
        el.querySelectorAll('[data-action="play"]').forEach(btn => {
            btn.addEventListener('click', () => this.play(btn.dataset.id));
        });
        el.querySelectorAll('[data-action="watch"]').forEach(btn => {
            btn.addEventListener('click', () => this.play(btn.dataset.id, { watch: true }));
        });
        el.querySelectorAll('[data-action="delete"]').forEach(btn => {
            btn.addEventListener('click', () => this.deleteRecording(btn.dataset.id));
        });
        el.querySelectorAll('[data-action="more"]').forEach(btn => {
            UI.menu.attach(btn, () => this.menuItems(btn.dataset.id), {
                label: btn.getAttribute('aria-label'),
                onClose: () => { if (this._drawWanted) this.draw(); }
            });
        });
        // Nothing coming up: no empty Coming up box, one quiet line here instead.
        const upcoming = this.failed.scheduled || this.data.upcoming === null ? null : this.visible(this.data.upcoming, 'schedule');
        if (upcoming && !upcoming.length && this.recordedFoot) {
            this.recordedFoot.hidden = false;
            this.recordedFoot.innerHTML = 'Nothing is scheduled to record. Choose Record on a programme in the TV Guide.';
        }
    },

    /** #62: the search box and the sort choice above the cards. */
    toolsHtml() {
        const e = UI.escape;
        const options = RecordingsPage.SORTS.map(([value, label]) =>
            `<option value="${value}"${this.view.sort === value ? ' selected' : ''}>${label}</option>`).join('');
        return `<div class="rec-tools">
            <input type="search" class="rec-input rec-search" data-action="search" data-id="q" value="${e(this.view.query)}" maxlength="120"
                placeholder="Search recordings" aria-label="Search recordings by title" autocomplete="off">
            <select class="rec-input rec-sort" data-action="sort" data-id="sort" aria-label="Sort recordings">${options}</select>
            ${this.view.selecting ? this.selectingHtml() : '<button type="button" class="btn btn-secondary" data-action="select-mode" data-id="select">Select</button>'}
        </div>`;
    },

    /** #62: the controls of select mode; the count is of the recordings shown and ticked. */
    selectingHtml() {
        const n = this.selectedIds().length;
        const all = this.selectableIds().length;
        return `<span class="rec-count" role="status" aria-live="polite">${n === 0 ? 'None selected' : `<span class="pig-amount">${n}</span> selected`}</span>
            <button type="button" class="btn btn-secondary" data-action="select-all" data-id="all">${n && n === all ? 'Select none' : 'Select all'}</button>
            <button type="button" class="btn btn-secondary btn-danger" data-action="delete-selected" data-id="delete"${n ? '' : ' disabled'}>Delete${n ? ` ${n}` : ''}</button>
            <button type="button" class="btn btn-secondary" data-action="select-mode" data-id="select">Done</button>`;
    },

    /** A recording can be picked unless it is still being recorded (Stop is how that ends). */
    pickable(item) { return item.status === 'completed' || item.status === 'failed'; },

    /** Ids of the pickable recordings shown now (after the search). */
    selectableIds() {
        return this.arrange(this.visible(this.data.recordings, 'recording')).filter(r => this.pickable(r)).map(r => String(r.id));
    },

    /** Ids ticked and still shown, never one in progress. */
    selectedIds() {
        const shown = new Set(this.selectableIds());
        return [...this.view.selected].filter(id => shown.has(id));
    },

    /**
     * #62: the recordings that match the search (a title containing the words, any case) in the chosen order. Newest
     * first puts a recording in progress first, as the Apple Recordings tab does; the other orders are plain.
     */
    arrange(items) {
        const words = this.view.query.trim().toLowerCase();
        const rows = words ? items.filter(r => String(r.title || '').toLowerCase().includes(words)) : [...items];
        const started = (r) => Number(r.started_at) || 0;
        const newest = (a, b) => (started(b) - started(a)) || (Number(b.id) - Number(a.id));
        const sorts = {
            newest: (a, b) => ((b.status === 'recording') - (a.status === 'recording')) || newest(a, b),
            oldest: (a, b) => (started(a) - started(b)) || (Number(a.id) - Number(b.id)),
            title: (a, b) => String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base', numeric: true }) || newest(a, b)
        };
        return rows.sort(sorts[this.view.sort] || sorts.newest);
    },

    /** The one rose Play: the newest completed recording not yet watched. */
    primaryId(items) {
        let best = null;
        for (const item of items) {
            if (item.status !== 'completed' || item.watched) continue;
            if (!best || (Number(item.started_at) || 0) > (Number(best.started_at) || 0)) best = item;
        }
        return best ? String(best.id) : null;
    },

    tileHtml(item, primaryId) {
        const e = UI.escape;
        const id = e(item.id);
        const tag = (text, tone) => `<span class="rec-tag${tone ? ` is-${tone}` : ''}">${e(text)}</span>`;
        const sep = '\u00a0<span class="rec-sep" aria-hidden="true">·</span> '; // a line may break after the dot

        // A programme image fills the picture; a channel logo (or the placeholder) sits whole on a plain surface.
        const logo = !item.image;
        const art = `<div class="rec-art${logo ? ' is-logo' : ''}"><img src="${e(this.proxiedLogo(item.image || item.channel_logo))}" alt="" loading="lazy"
            onerror="this.onerror=null;this.src='/img/placeholder.png';this.parentNode.classList.add('is-logo')"></div>`;

        const progress = this.progressOf(item);
        const bar = progress ? `<div class="rec-tile-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress.percent}" aria-label="Watched"><span style="width:${progress.percent}%"></span></div>` : '';

        const size = this.formatSize(item.file_size_bytes);
        const meta = [
            item.channel_name ? `<span class="rec-nw">${e(item.channel_name)}</span>` : '',
            item.part > 1 ? `Part <span class="pig-amount">${Number(item.part)}</span>${item.provider_name ? ` (${e(item.provider_name)})` : ''}` : '',
            item.started_at ? `<span class="pig-amount">${e(UI.dateTime(item.started_at))}</span>` : '',
            size ? `<span class="pig-amount">${size}</span>` : ''
        ].filter(Boolean).join(sep);

        const tags = [];
        if (item.status === 'completed') tags.push(tag('Completed', 'ok'));
        else if (item.status === 'failed') tags.push(tag('Failed', 'bad'));
        else if (item.status === 'recording') tags.push(tag('Recording', 'recording'));
        else tags.push(tag(this.statusLabel(item.status)));
        if (item.is_partial) tags.push(tag('Partial', 'warn'));
        if (item.status === 'completed' && item.watched) tags.push(tag('Watched'));
        if (item.ad_detect_status === 'pending') tags.push(tag('Waiting to find breaks'));
        if (item.ad_detect_status === 'running') tags.push(tag('Finding breaks…'));
        if (item.ad_detect_status === 'unavailable') tags.push(tag('Break detection unavailable'));
        if (item.ad_detect_status === 'done') tags.push(tag('Breaks marked'));
        if (item.ad_detect_status === 'failed') tags.push(tag('Break detection failed', 'bad'));
        if (item.compress_status === 'done') tags.push(tag('Compressed'));

        // The reasons are written in the card, never only in a hover title.
        const notes = [];
        if (item.is_partial) {
            const minutes = Math.round((Number(item.missed_start_ms) || 0) / 60000);
            const why = item.missed_start_ms > 30000
                ? `missing the first ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
                : 'stopped before the programme ended';
            notes.push(`<p class="rec-note"><b>Partial:</b> ${why}</p>`);
        }
        if (item.status === 'failed' && item.error) notes.push(`<p class="rec-err">${e(item.error)}</p>`);
        // #554: what a recording that changed format lacks, here or everywhere (docs/CLIENT-CONTRACT.md). Gaps, before it, are not shown.
        const format = item.status === 'completed' && /The recording (went|may have gone) on in another format.*/.exec(item.error || '');
        if (format) notes.push(`<p class="rec-note">${e(format[0])}</p>`);
        if (item.ad_detect_status === 'unavailable' && item.ad_detect_error) notes.push(`<p class="rec-note"><b>Break detection unavailable:</b> ${e(item.ad_detect_error)}</p>`);
        if (item.ad_detect_status === 'failed' && item.ad_detect_error) notes.push(`<p class="rec-err"><b>Break detection failed:</b> ${e(item.ad_detect_error)}</p>`);
        if (progress) notes.push(`<p class="rec-progress"><span class="pig-amount">${e(progress.left)}</span></p>`);

        const actions = item.status === 'failed'
            ? `<button type="button" class="btn btn-secondary" data-action="delete" data-id="${id}">Delete</button>`
            : (item.status === 'completed'
                ? `<button type="button" class="btn ${String(item.id) === primaryId ? 'btn-primary' : 'btn-secondary'} btn-play" data-action="play" data-id="${id}">${REC_PLAY_ICON}Play</button>`
                : (item.status === 'recording' && item.watch_live === true
                    ? `<button type="button" class="btn btn-secondary btn-play" data-action="watch" data-id="${id}">${REC_PLAY_ICON}Watch from start</button>`
                    : ''))
              + `<button type="button" class="btn btn-secondary btn-more" data-action="more" data-id="${id}" aria-haspopup="menu" aria-expanded="false" aria-label="More for ${e(item.title)}">⋯</button>`;

        const pick = !this.view.selecting ? '' : (this.pickable(item)
            ? `<label class="rec-pick"><input type="checkbox" data-action="pick" data-id="${id}" aria-label="Select ${e(item.title)}"${this.view.selected.has(String(item.id)) ? ' checked' : ''}></label>`
            : '<span class="rec-pick is-off" title="Still recording: use Stop in Coming up">Recording</span>');
        const picked = this.view.selecting && this.view.selected.has(String(item.id)) ? ' is-picked' : '';
        return `<article class="rec-tile${picked}" data-id="${id}">${pick}${art}${bar}<div class="rec-tile-body">
            <h4 class="rec-title" title="${e(item.title)}">${e(item.title)}</h4>
            <div class="rec-meta">${meta}</div>
            <div class="rec-tags">${tags.join('')}</div>
            ${notes.join('')}
            <div class="rec-actions">${actions}</div>
        </div></article>`;
    },

    /** What the "⋯" menu of a recording offers. */
    menuItems(id) {
        const item = (this.data.recordings || []).find(r => String(r.id) === String(id));
        if (!item) return [];
        const items = [];
        if (item.status === 'completed') {
            // #554: a player shows only one format of a .ts, so its parts are downloaded one by one.
            const parts = item.segment_original ? JSON.parse(item.segment_parts || '[]') : [];
            if (!parts.length || item.segment_original !== item.file_path) items.push({ label: 'Download', href: API.recordings.downloadUrl(item.id), download: true });
            parts.forEach((part, i) => items.push({ label: `Download part ${i + 1}, from ${this.formatClock(part.startSec)}`, href: API.recordings.partUrl(item.id, i + 1), download: true }));
            // #62: as the Apple app's Find breaks; not while a search runs, and not where this image has no detector.
            if (!['running', 'pending', 'unavailable'].includes(item.ad_detect_status)) {
                const label = item.ad_detect_status === 'failed' ? 'Retry finding breaks' : (item.ad_detect_status === 'done' ? 'Find breaks again' : 'Find breaks');
                items.push({ label, run: () => this.findBreaks(item.id) });
            }
        }
        items.push({ label: 'Delete', run: () => this.deleteRecording(item.id), danger: true });
        return items;
    },

    // 0207: this login's progress through a completed recording: a bar part-way through (with the time left); the
    // "Watched" tag once watched; nothing for one not started.
    progressOf(item) {
        if (item.status !== 'completed' || item.watched) return null;
        const position = Number(item.position_sec) || 0;
        const duration = Number(item.duration_sec) || 0;
        if (position <= 0 || duration <= 0) return null;
        const percent = Math.min(100, Math.max(1, Math.round((position / duration) * 100)));
        const minutes = Math.max(1, Math.round((duration - position) / 60));
        const left = minutes < 60 ? `${minutes} min left`
            : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''} left`;
        return { percent, left };
    },

    // H:MM:SS
    formatClock(sec) {
        const total = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    },

    /** #62: look for commercial breaks now (or again); the card's tag follows it from waiting to marked or failed. */
    async findBreaks(id) {
        try {
            await API.recordings.detectAds(id);
            UI.toast('Looking for commercial breaks. This can take a few minutes.');
            await this.refresh();
            this.startBreaksWatch();
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not start looking for breaks.'), { kind: 'error' });
        }
    },

    startBreaksWatch() {
        if (this._breaksTimer) clearInterval(this._breaksTimer);
        this._breaksTimer = setInterval(async () => {
            // Only refresh while this page is actually on screen, in a visible tab (#239).
            if (document.hidden || (this.recordingsList && this.recordingsList.offsetParent === null)) return;
            await this.refresh();
            const stillGoing = (this.recordings || []).some(
                r => ['running', 'pending'].includes(r.ad_detect_status)
            );
            if (!stillGoing) {
                clearInterval(this._breaksTimer);
                this._breaksTimer = null;
            }
        }, 4000);
    },

    /**
     * Resume watching after a page load if the server is finding breaks, so
     * the status is live whether or not this browser started the job.
     */
    resumeBreaksWatchIfNeeded() {
        const active = (this.recordings || []).some(
            r => ['running', 'pending'].includes(r.ad_detect_status)
        );
        if (active) this.startBreaksWatch();
    },

    // A recording scheduled since 0121 (or by the Apple client) stores the library's
    // /api/logo/ path; an older one may hold the provider's own logo URL, used as is
    // (the server's image passthrough went in 0122).
    proxiedLogo(url) {
        return url || '/img/placeholder.png';
    },

    formatSize(bytes) {
        if (!bytes) return '';
        const gb = bytes / (1024 * 1024 * 1024);
        if (gb >= 1) return `${gb.toFixed(1)} GB`;
        const mb = bytes / (1024 * 1024);
        return `${mb.toFixed(0)} MB`;
    },

    statusLabel(status) {
        const labels = {
            scheduled: 'Scheduled',
            waiting: 'Waiting for viewer',
            recording: 'Recording',
            completed: 'Completed',
            failed: 'Failed',
            cancelled: 'Cancelled',
            cancelling: 'Cancelling…',
            missed: 'Missed'
        };
        return labels[status] || status;
    }
});
