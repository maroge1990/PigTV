/**
 * Recordings (DVR) Page Controller
 * #276 (option B, 11 Nov 2026): Recorded as picture cards (one rose Play: the newest recording not yet watched), Coming
 * up as a strip of compact items, then Recording rules and Recent problems side by side. Each list draws its own
 * loading, empty and load-error state; when all three fail, one page-level block replaces them.
 * Deleting and cancelling happen at once with a 10-second Undo (UI.undoable): the item leaves the page, and the request
 * is sent only when the notice ends without Undo (a second delete ends the first one's notice, which sends it), or at
 * once, with keepalive, if the browser page is left or hidden or the person signs out first. Stop on a recording in
 * progress still confirms, and a cancel whose recording has started meanwhile is not sent.
 *
 * Its other parts are in pages/recordings/, each added to RecordingsPage and loaded after this file by index.html:
 *   Recorded  the finished recordings: search, sort, select, their cards and menu
 *   ComingUp  the bookings, the clash choice, and the ones that failed or were missed
 *   Rules     the recording rules
 *   Undo      delete and cancel, with their Undo
 *   Player    playing a recording: where to resume, commercial breaks, Go to live
 */
const REC_PLAY_ICON = '<svg class="icon" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';

class RecordingsPage {
    static SORTS = [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['title', 'Title A–Z']];
    // #335: Go to live (a recording still recording): its own icon, an arrow to a dot; shown when more than NEAR_LIVE_SEC
    // behind the newest point; it lands LIVE_MARGIN_SEC before the end of what can be seeked; Back is offered GO_LIVE_UNDO_MS.
    static GO_LIVE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h11"/><path d="M10 8l4 4-4 4"/><circle cx="19" cy="12" r="2.6" fill="currentColor" stroke="none"/></svg>';
    static NEAR_LIVE_SEC = 30;
    static LIVE_MARGIN_SEC = 3;
    static GO_LIVE_UNDO_MS = 8000;
    static LIVE_CHECK_MS = 30000;

    constructor(app) {
        this.app = app;
        const $ = (id) => document.getElementById(id);
        this.pageState = $('recordings-page-state');
        this.recordedSection = $('recorded-section');
        this.recordedCount = $('recorded-count');
        this.recordingsList = $('recordings-list');
        this.recordedFoot = $('recorded-foot');
        this.scheduledSection = $('scheduled-section');
        this.scheduledCount = $('scheduled-count');
        this.scheduledList = $('scheduled-recordings-list');
        this.rulesSection = $('rules-section');
        this.rulesCount = $('rules-count');
        this.rulesList = $('recording-rules-list'); // R5
        this.recentProblemsSection = $('recent-problems-section');
        this.recentProblemsList = $('recent-problems-list');
        this._refreshTimer = null;
        // What each list last answered (null: not yet) and whether its last load failed.
        this.data = { recordings: null, upcoming: null, recent: null, rules: null };
        this.failed = { recordings: false, scheduled: false, rules: false };
        // Deletes waiting for their Undo notice to end, by key: 'recording:3', 'schedule:7' (a cancel or a recent
        // problem: the same request), 'rule:2'. A pending item is never drawn, whatever a refresh brings back.
        this.pending = new Map();
        // #62: how Recorded is shown. Kept across redraws and refreshes; not saved.
        this.view = { query: '', sort: 'newest', selecting: false, selected: new Set() };
        this.init();
    }

    init() {
        const form = document.getElementById('rule-add-form');
        if (form) form.addEventListener('submit', (e) => { e.preventDefault(); this.addSportRule(); });
        this.draw();
    }

    async show() {
        await this.refresh();
        // Keep the list reasonably fresh while the page is open (status changes
        // as scheduled recordings start/finish)
        // #239 (0485): not while the tab is hidden (the breaks watch below likewise)
        this._refreshTimer = setInterval(() => { if (!document.hidden) this.refresh(); }, 30000);
    }

    hide() {
        if (this._refreshTimer) {
            clearInterval(this._refreshTimer);
            this._refreshTimer = null;
        }
    }

    async refresh() {
        await Promise.all([this.fetchScheduled(), this.fetchRecordings(), this.fetchRules()]);
        this.draw();
    }

    async loadRules() { await this.fetchRules(); this.draw(); }
    async loadScheduled() { await this.fetchScheduled(); this.draw(); }
    async loadRecordings() { await this.fetchRecordings(); this.draw(); }

    async fetchRules() {
        try {
            this.data.rules = await API.recordings.getRules();
            this.failed.rules = false;
        } catch (err) {
            console.error('Failed to load recording rules:', err);
            this.failed.rules = true;
        }
    }

    async fetchScheduled() {
        try {
            // 0156: include=recent also returns missed/failed schedules from the last
            // 7 days, so a silent overnight failure (like schedule #3's "0.0 GB free")
            // stays visible here instead of simply vanishing.
            const items = await API.recordings.getScheduledWithRecent();
            this.data.upcoming = items.filter(x => x.status !== 'missed' && x.status !== 'failed');
            this.data.recent = items.filter(x => x.status === 'missed' || x.status === 'failed');
            this.failed.scheduled = false;
        } catch (err) {
            console.error('Failed to load scheduled recordings:', err);
            this.failed.scheduled = true;
        }
    }

    async fetchRecordings() {
        try {
            const items = await API.recordings.getAll();
            const wasActive = (this.recordings || []).some(
                r => ['running', 'pending'].includes(r.ad_detect_status)
            );
            this.recordings = items;
            this.data.recordings = items;
            this.failed.recordings = false;
            if (!wasActive && !this._breaksTimer) this.resumeBreaksWatchIfNeeded();
        } catch (err) {
            console.error('Failed to load recordings:', err);
            this.failed.recordings = true;
        }
    }

    // Draw one list from given rows (also how the tests feed the page).
    renderRecordings(items) { this.data.recordings = items || []; this.failed.recordings = false; this.draw(); }
    renderScheduled(items) { this.data.upcoming = items || []; this.failed.scheduled = false; this.draw(); }
    renderRecentProblems(items) { this.data.recent = items || []; this.draw(); }
    renderRules(rules) { this.data.rules = rules || []; this.failed.rules = false; this.draw(); }

    // ---- drawing -------------------------------------------------------------

    /** Items of a list that are not waiting to be deleted. */
    visible(list, kind) {
        return (list || []).filter(x => !this.pending.has(`${kind}:${x.id}`));
    }

    draw() {
        // A refresh while a "⋯" menu is open would take its button away: draw when it closes instead.
        if (UI.menu && UI.menu.isOpen()) { this._drawWanted = true; return; }
        this._drawWanted = false;
        // #276 review: a redraw (the 30 s refresh, a delete sent) replaces the buttons; focus on one goes back to the
        // same button drawn again, never to the page.
        const had = typeof document !== 'undefined' ? document.activeElement : null;
        const keep = had && had.dataset && had.dataset.action && had.closest && had.closest('#page-recordings')
            ? { action: had.dataset.action, id: had.dataset.id } : null;
        this.drawLists();
        if (!keep || (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected !== false)) return;
        const page = document.getElementById('page-recordings');
        const again = page && page.querySelector && page.querySelector(`[data-action="${keep.action}"][data-id="${keep.id}"]`);
        if (again && again.focus) again.focus({ preventScroll: true });
    }

    drawLists() {
        const allFailed = this.failed.recordings && this.failed.scheduled && this.failed.rules;
        const sections = [this.recordedSection, this.scheduledSection, this.rulesSection, this.recentProblemsSection];
        if (this.pageState) this.pageState.hidden = !allFailed;
        if (allFailed) {
            sections.forEach(s => { if (s) s.hidden = true; });
            UI.setState(this.pageState, 'error', { title: 'Recordings could not be loaded', detail: 'The server did not answer. Nothing is lost: programmes already recorded are safe, and anything scheduled will still record. Live TV and the TV Guide still work.' },
                { run: () => this.refresh(), primary: true }, { className: 'rec-empty' });
            return;
        }
        if (this.pageState) this.pageState.innerHTML = '';
        if (this.recordedSection) this.recordedSection.hidden = false;
        if (this.rulesSection) this.rulesSection.hidden = false;
        this.drawRecorded();
        this.drawComingUp();
        this.drawRules();
        this.drawProblems();
    }

    /** Placeholder shapes while a list loads: no text, hidden from screen readers (the one status line speaks). */
    skeleton(kind) {
        const sk = (cls) => `<span class="rec-sk ${cls}"></span>`;
        if (kind === 'tiles') {
            const tile = `<div class="rec-sk-tile">${sk('rec-sk-art')}<div class="rec-sk-body">${sk('rec-sk-line')}${sk('rec-sk-line is-short')}${sk('rec-sk-button')}</div></div>`;
            return `<div class="rec-grid" aria-hidden="true">${tile.repeat(3)}</div>`;
        }
        if (kind === 'chips') {
            const chip = `<div class="rec-sk-chip">${sk('rec-sk-line is-short')}${sk('rec-sk-line')}</div>`;
            return `<div class="rec-strip" aria-hidden="true">${chip.repeat(2)}</div>`;
        }
        const row = `<li class="rec-row"><div class="rec-sk-body">${sk('rec-sk-line')}${sk('rec-sk-line is-short')}</div></li>`;
        return `<ul class="rec-list" aria-hidden="true">${row.repeat(2)}</ul>`;
    }

    openGuide() {
        if (this.app && typeof this.app.navigateTo === 'function') this.app.navigateTo('guide');
    }

}

window.RecordingsPage = RecordingsPage;
