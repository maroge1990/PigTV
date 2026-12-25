/**
 * Status Page (admin; 0124, roadmap W2.2)
 *
 * What the server is doing now, from GET /api/status: live sessions, recordings,
 * the last plays (first-picture times, cold/warm/profile starts, failures), sync
 * health per source, free disk, and the build. Refreshed every 5 seconds while
 * the page is shown, and not at all when it is not.
 *
 * 0288: the page opens on what an admin acts on - warnings, providers, what is playing and
 * recording, the last 7 days' problems (only when there are some) - and everything kept for
 * troubleshooting is behind "Show details", remembered in this browser.
 */

class StatusPage {
    constructor(app) {
        this.app = app;
        this.timer = null;
        this.refreshMs = 5000;
        this.shown = false;
        // R16: per container, section key -> the html last drawn, so an unchanged section is left alone
        this.rendered = { 'status-content': new Map(), 'status-more': new Map() };
        this.showDetails = false;
        try { this.showDetails = localStorage.getItem(StatusPage.DETAILS_KEY) === '1'; } catch (e) { /* storage blocked: closed */ }
        // R16: nothing is polled while the tab is hidden; on return it refreshes at once.
        document.addEventListener?.('visibilitychange', () => {
            if (!this.shown) return;
            if (document.hidden) this.stopTimer();
            else this.start();
        });
        // 0182: stopping a stuck stream moved here from Settings -> Debug. The table is rebuilt
        // every 5 s, so the buttons are handled where they bubble to.
        for (const id of Object.keys(this.rendered)) document.getElementById(id)?.addEventListener('click', (e) => {
            const button = e.target?.closest?.('button[data-status-details], button[data-kill-session], button[data-kill-all], button[data-backup-download]');
            if (!button) return;
            if (button.dataset?.statusDetails !== undefined) this.toggleDetails();
            else if (button.dataset?.backupDownload !== undefined) this.downloadBackup(button);
            else this.kill(button);
        });
    }

    /**
     * #45 (0898): the newest database backup, after a warning: it holds the providers' logins. Fetched with this
     * browser's sign-in header (never a token in the address) and saved from the answer.
     */
    async downloadBackup(button) {
        if (!confirm(StatusPage.BACKUP_WARNING)) return;
        button.disabled = true;
        try {
            const { blob, name } = await API.status.downloadBackup();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not download the backup.'), { kind: 'error' });
        } finally {
            button.disabled = false;
        }
    }

    async init() { }

    /** 0288: show or hide the troubleshooting sections; remembered in this browser. */
    toggleDetails() {
        this.showDetails = !this.showDetails;
        try { localStorage.setItem(StatusPage.DETAILS_KEY, this.showDetails ? '1' : '0'); } catch (e) { /* not remembered */ }
        this.syncEpgPanel();
        if (this.showDetails) this.loadExtras();
        // #129 (0370): the last answer has no details when they were closed, so opening them asks again.
        if (this.showDetails && this.shown) { this.refresh(); return; }
        if (this.lastStatus) this.draw(this.lastStatus);
    }

    /** The hardware, the guide categories and the sport found in the guide sit outside the refreshed content: they are details too. */
    syncEpgPanel() {
        const panel = document.getElementById('status-epg-categories');
        if (panel && panel.style) panel.style.display = this.showDetails ? '' : 'none';
        for (const id of ['status-hardware', 'status-sport']) {
            const el = document.getElementById(id);
            if (el) el.hidden = !this.showDetails;
        }
    }

    /** What those panels hold: read once per visit, not every 5 s. */
    loadExtras() {
        this.loadEpgCategories();
        const settings = this.app?.pages?.settings;
        settings?.sportPreview?.loadSports();
        settings?.hardware?.loadHardwareInfo();
    }

    async kill(button) {
        const all = button.dataset.killAll !== undefined;
        if (all && !confirm('Stop every live stream? Anyone watching is cut off; recordings are not affected.')) return;
        button.disabled = true;
        try {
            if (all) await API.transcode.killAllSessions();
            else await API.transcode.killSession(button.dataset.killSession);
        } catch (err) {
            UI.toast(UI.errorText(err, all ? 'Could not stop the streams.' : 'Could not stop the stream.'), { kind: 'error' });
        }
        await this.refresh();
    }

    show() {
        this.shown = true;
        this.showSetup();
        this.syncEpgPanel();
        if (this.showDetails) this.loadExtras();
        if (document.hidden) return; // refreshed when the tab is next visible
        this.start();
    }

    /** #63: an admin's setup steps still open, at the top. */
    showSetup() {
        const box = document.getElementById('status-setup');
        if (!box || typeof FirstRun === 'undefined' || !FirstRun.isAdmin()) return;
        this.setup ||= new FirstRun({ onSynced: () => this.app.channelList.reload() });
        this.setup.show(box);
    }

    start() {
        this.refresh();
        this.stopTimer();
        this.timer = setInterval(() => this.refresh(), this.refreshMs);
    }

    stopTimer() {
        clearInterval(this.timer);
        this.timer = null;
    }

    hide() {
        this.shown = false;
        this.setup?.stop();
        this.stopTimer();
    }

    /**
     * What an admin acts on goes above the notifications form, which is the page's own and never redrawn (what is being typed
     * stays); "Show details" and what it opens go below it.
     */
    draw(status) {
        const parts = this.parts(status);
        const cut = parts.findIndex(([k]) => k === 'details');
        this.paint('status-content', parts.slice(0, cut));
        this.paint('status-more', parts.slice(cut));
    }

    /**
     * R16: draw only the sections whose html changed. Falls back to one full draw when the set of
     * sections changed or a section's element is missing. An open <details> inside a redrawn
     * section stays open, and the scroll position is put back.
     */
    paint(id, parts) {
        const content = document.getElementById(id);
        if (!content) return 0;
        const rendered = this.rendered[id];
        const keys = parts.map(p => p[0]).join('|');
        const sameShape = rendered.size === parts.length && [...rendered.keys()].join('|') === keys;
        const scroller = content.closest?.('.settings-body') || content.parentElement || null;
        const top = scroller ? scroller.scrollTop : 0;
        const open = [...(content.querySelectorAll?.('details') || [])].map(d => !!d.open);
        let changed = 0;
        const wrap = (k, html) => `<div class="status-part" data-status-section="${k}">${html}</div>`;
        if (!sameShape) {
            content.innerHTML = parts.map(([k, html]) => wrap(k, html)).join('');
            changed = parts.length;
        } else {
            for (const [k, html] of parts) {
                if (rendered.get(k) === html) continue;
                const el = content.querySelector?.(`[data-status-section="${k}"]`);
                if (!el) { content.innerHTML = parts.map(([kk, h]) => wrap(kk, h)).join(''); changed = parts.length; break; }
                el.innerHTML = html;
                changed++;
            }
        }
        this.rendered[id] = new Map(parts);
        if (changed) {
            const now = content.querySelectorAll?.('details') || [];
            [...now].forEach((d, i) => { if (open[i]) d.open = true; });
            if (scroller && scroller.scrollTop !== top) scroller.scrollTop = top;
        }
        return changed;
    }

    async refresh() {
        const content = document.getElementById('status-content');
        const updated = document.getElementById('status-updated');
        // #557: an answer older than the one drawn is dropped (a newer one still out drops nothing: every one may be slow)
        const serial = this.asked = (this.asked || 0) + 1;
        const older = () => serial < (this.drawn || 0);
        try {
            const status = await API.status.get({ details: this.showDetails });
            if (older()) return;
            this.drawn = serial;
            this.lastStatus = status;
            this.app?.pages?.settings?.menu?.fromStatus(status);
            this.draw(status);
            if (updated) updated.textContent = `Updated ${UI.clock(status.generatedAt || Date.now())} · every 5 s`;
        } catch (err) {
            if (older()) return;
            console.error('Status refresh failed:', err);
            // #557: refused (an admin made a viewer meanwhile): nothing of it stays on the screen, and it stops asking
            if (err && err.status === 403) {
                this.drawn = serial;
                this.stopTimer();
                this.lastStatus = null;
                for (const id of Object.keys(this.rendered)) {
                    this.rendered[id] = new Map();
                    const el = document.getElementById(id);
                    if (el) el.innerHTML = '';
                }
                if (updated) updated.textContent = '';
                if (content) UI.setState(content, 'error', 'The server status could not be loaded.', { run: () => this.start() });
                return;
            }
            if (updated) updated.textContent = 'Could not refresh: trying again every 5 s.';
            if (content && !content.querySelector('.status-section')) {
                this.rendered['status-content'] = new Map();
                UI.setState(content, 'error', 'The server status could not be loaded.', { run: () => this.refresh() });
            }
        }
    }

    /**
     * 0147: the EPG categories the provider's guide tags programmes with, and how
     * many programmes carry each (GET /api/sports/categories). What sport can be
     * recognised by. Its own panel, loaded once per visit: it changes only when an
     * EPG sync lands, and the 5 s refresh would close it every time.
     */
    async loadEpgCategories() {
        const panel = document.getElementById('status-epg-categories');
        if (!panel) return;
        if (!panel.querySelector?.('details')) panel.innerHTML = this.section('Guide categories', UI.stateBlock('loading'));
        try {
            const rows = await API.sports.categories();
            panel.innerHTML = this.renderEpgCategories(Array.isArray(rows) ? rows : []);
        } catch (err) {
            console.error('Guide categories failed to load:', err);
            panel.innerHTML = this.section('Guide categories', '<div class="status-epg-state"></div>');
            UI.setState(panel.querySelector?.('.status-epg-state') || panel, 'error', 'The guide categories could not be loaded.', { run: () => this.loadEpgCategories() });
        }
    }

    renderEpgCategories(rows) {
        const e = (v) => UI.escape(v);
        if (!rows.length) {
            return this.section('Guide categories', UI.stateBlock('empty', { title: 'The guide has no programme categories yet',
                detail: 'They appear after the next guide sync (Settings → Providers).' }));
        }
        const table = this.table(['Category', 'Programmes'], rows.map(r => [e(r.category), e(r.programmes)]), '');
        return this.section('Guide categories',
            `<p class="setting-hint">The categories your provider's guide gives its programmes, most used first: one of the ways sport is recognised.</p>` +
            `<details class="status-epg-categories"><summary>${rows.length} categor${rows.length === 1 ? 'y' : 'ies'}</summary>${table}</details>`);
    }

    /** Rounded tabular numerals for a figure (guide section 5). `html` must already be escaped. */
    amt(html) {
        return `<span class="pig-amount">${html}</span>`;
    }

    duration(sec) {
        if (sec === null || sec === undefined || !Number.isFinite(sec)) return '–';
        const s = Math.max(0, Math.round(sec));
        if (s < 60) return this.amt(`${s}s`);
        const m = Math.floor(s / 60);
        if (m < 60) return this.amt(`${m}m ${s % 60}s`);
        return this.amt(`${Math.floor(m / 60)}h ${m % 60}m`);
    }

    time(ms) {
        return ms ? this.amt(this.timeText(ms)) : '–';
    }

    /** Hours and minutes in the app's one clock format (never seconds). */
    timeText(ms) {
        return UI.clock(ms);
    }

    /** The clock time of a programme end, as figures. */
    timeShort(ms) {
        return ms ? this.amt(this.timeText(ms)) : '–';
    }

    when(ms) {
        if (!ms) return 'never';
        const d = new Date(ms);
        const today = new Date();
        return this.amt(d.toDateString() === today.toDateString() ? UI.clock(d) : UI.dateTime(d));
    }

    bytes(n) {
        if (!Number.isFinite(n)) return '–';
        const gb = n / (1024 ** 3);
        return this.amt(gb >= 1 ? `${gb.toFixed(gb >= 100 ? 0 : 1)} GB` : `${Math.round(n / (1024 ** 2))} MB`);
    }

    /** R12: what in-stream recovery and the hot standby are doing, and each followed stream. */
    renderRelay(relay) {
        const e = (v) => UI.escape(v);
        if (!relay) return '';
        const mode = `In-stream recovery is ${relay.enabled ? 'on' : 'off'}; hot standby is ${relay.enabled && relay.standby ? 'on' : 'off'}. `
            + '<span class="setting-hint">(Settings → Playback. A change applies to plays started afterwards.)</span>';
        const streams = relay.streams || [];
        if (!streams.length) return `<p class="setting-hint">${mode}${relay.enabled ? 'No stream is being followed.' : ''}</p>`;
        return `<p class="setting-hint">${mode}</p>` + this.table(
            ['Channel', 'Provider', 'State', 'Switches', 'Standby', 'Last reason'],
            streams.map(r => [
                e(r.channel || 'A channel'), e(r.provider || '–'),
                `<span class="status-event ${r.state === 'failed' ? 'status-failure' : ''}">${e(r.state)}</span>`,
                this.amt(e(r.switches)),
                r.standby ? `${e(r.standby)} (${r.standbyReady ? 'ready' : 'starting'})` : (r.standbyMode ? 'none' : 'off'),
                r.lastReason ? `${e(r.lastReason.code)} <span class="setting-hint">${this.when(r.lastReason.at)}</span>` : '–'
            ]), 'Nothing followed');
    }

    section(title, body) {
        return `<div class="settings-section status-section"><h3>${UI.escape(title)}</h3>${body}</div>`;
    }

    table(headers, rows, empty) {
        if (!rows.length) return empty ? UI.stateBlock('empty', empty) : '';
        return `<div class="user-list-container"><table class="user-table status-table">
            <thead><tr>${headers.map(h => `<th>${UI.escape(h)}</th>`).join('')}</tr></thead>
            <tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody>
        </table></div>`;
    }

    // 0157: a clear warning when the recordings folder itself is the problem -
    // missing, not writable, or (the case that actually happened live) an
    // unmounted network share reading back as a near-empty filesystem.
    renderRecordingsFolderWarning(folder) {
        if (!folder || folder.ok !== false) return '';
        const e = (v) => UI.escape(v);
        const reasons = {
            missing: `does not exist: ${e(folder.root)}`,
            'not-writable': `is not writable: ${e(folder.root)}`,
            tiny: `isn't reachable: only ${this.bytes(folder.freeBytes)} free at ${e(folder.root)}. Is the network share connected?`,
            'low-space': `is low on space: only ${this.bytes(folder.freeBytes)} free at ${e(folder.root)}`
        };
        const reason = reasons[folder.problem] || `is not usable: ${e(folder.root)}`;
        return `<div class="settings-section status-section status-warning">
            <h3>Recordings folder</h3>
            <p class="setting-hint">The recordings folder ${reason}</p>
        </div>`;
    }

    /** #653: the recorder could not start, so nothing records until it does (the server goes on trying). */
    renderRecorderWarning(recorder) {
        if (!recorder || recorder.running !== false) return '';
        return `<div class="settings-section status-section status-warning">
            <h3>The recorder is not running</h3>
            <p class="setting-hint">${UI.escape(recorder.reason || '')} Nothing records until it runs. PigTV keeps trying to start it.</p>
        </div>`;
    }

    /** Sport fixtures (0161): per league, last successful fetch, fixture count, last error. */
    renderSportFixtures(fx) {
        const e = (v) => UI.escape(v);
        if (!fx || !fx.enabled) {
            return this.section('Sport fixtures', '<p class="setting-hint">Off (PIGTV_SPORT_FIXTURES=0): live/replay relies on the heuristics only.</p>');
        }
        return this.section('Sport fixtures', this.table(
            ['League', 'Last fetched', 'Fixtures', 'Last error'],
            (fx.leagues || []).map(l => [e(l.league), this.when(l.lastSuccessAt), this.amt(e(l.fixtureCount ?? '–')), e(l.lastError || '')]),
            'Nothing fetched yet (no followed league ESPN covers, or the first refresh has not run)'));
    }

    /** R16: what each connection is for. The purpose is shown as the server sent it, so a new one just appears. */
    renderUses(uses) {
        if (!Array.isArray(uses) || !uses.length) return '<span class="setting-hint">idle</span>';
        const e = (v) => UI.escape(v);
        const cls = (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, '-');
        return `<span class="status-uses">${uses.map(u =>
            `<span class="status-use status-use-${e(cls(u.purpose))}" title="${e(u.channel || '')}">${e(u.purpose)}${u.channel ? ` · ${e(u.channel)}` : ''}${u.shared ? ' · shared' : ''}</span>`).join('')}</span>`;
    }

    /** R16: preparation queue (0193), sport event builds (0195) and the server's event-loop lateness. */
    renderHealth(status) {
        const e = (v) => UI.escape(v);
        const ms = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '–' : `${Math.round(Number(v) * 10) / 10} ms`);
        const metric = (label, value) => `<span class="status-metric">${e(label)} <b class="pig-amount">${value}</b></span>`;
        const html = [];
        const ld = status.loopDelay;
        if (ld) {
            const row = (name, h) => h ? metric(name, `p50 ${ms(h.p50)} · p99 ${ms(h.p99)} · max ${ms(h.max)}`) : '';
            html.push(`<h4>Server event loop (lateness)</h4><div class="status-metrics">${row('Last minute', ld.lastMinute)}${row('Since start', ld.sinceStart)}</div>`);
        }
        // #29: the sport score collector's cost per tick (last hour)
        const sc = status.sportCollector;
        // #238: how often it fetches now, and why
        const pace = sc && sc.cadence && sc.cadence.everySec
            ? metric('Fetching', `every ${sc.cadence.everySec >= 60 ? `${e(sc.cadence.everySec / 60)} min` : `${e(sc.cadence.everySec)} s`} (${e({ looking: 'someone is looking at sport', recording: 'a recording is running', 'nobody looking': 'nobody is looking' }[sc.cadence.why] || sc.cadence.why)})`)
            : '';
        if (sc && sc.ticks) {
            const kb = (v) => `${Math.round(Number(v) / 1024)} KB`;
            const row = (name, t) => metric(name, `${ms(t.busyMs)} on the loop (longest parse ${ms(t.maxParseMs)}) · ${e(t.requests)} fetched · ${kb(t.bytes)}`);
            html.push(`<h4>Sport score collector (per tick, last ${e(sc.ticks)})</h4><div class="status-metrics">${pace}${row('Last', sc.last)}${row('p95', sc.p95)}${row('Worst', sc.max)}</div>`);
        } else if (pace) {
            html.push(`<h4>Sport score collector</h4><div class="status-metrics">${pace}</div>`);
        }
        const prep = status.preparation;
        if (prep && prep.counts) {
            const c = prep.counts;
            const cur = prep.current ? `Preparing now: ${e(prep.current.title || `recording ${prep.current.id}`)}.` : 'Nothing being prepared.';
            html.push(`<h4>Recording preparation</h4><div class="status-metrics">${metric('Waiting', e(c.pending))}${metric('Preparing', e(c.preparing))}${metric('Ready', e(c.ready))}${metric('Failed', e(c.failed))}</div>`
                + `<p class="setting-hint">${prep.enabled === false ? 'Preparation is switched off. ' : ''}${cur}</p>`
                + (prep.lastError ? `<p class="setting-hint"><span class="status-event status-failure">Last error</span> ${e(prep.lastError.title || '')}: ${e(prep.lastError.error)}</p>` : ''));
        }
        const ing = status.ingest;
        if (ing && (ing.enabled || ing.ingests.length)) {
            const rows = ing.ingests.map(i => `<li>Ingest ${e(i.id)} · ${e(i.state)} · ${e(i.subscribers.length)} reading (${i.subscribers.map(s => e(s.purpose || '?')).join(', ')}) · ${e(i.kbps)} kb/s · buffer ${e(Math.round(i.bufferBytes / 1048576))} MB · ${e(i.reconnects)} reconnects${typeof i.behindSec === 'number' ? ` · ${e(i.behindSec)} s behind real time (most ${e(i.maxBehindSec)} s)` : ''}${i.repeatingNote ? ` · <span class="status-event status-failure">${e(i.repeatingNote)}</span>` : ''}</li>`).join('');
            html.push(`<h4>Shared provider connections</h4>${rows ? `<ul>${rows}</ul>` : '<p class="setting-hint">None open.</p>'}`
                + (ing.recent.length ? `<p class="setting-hint">Last closed: ${ing.recent.map(r => `ingest ${e(r.id)} (${e(r.why)})`).join(', ')}</p>` : ''));
        }
        const seg = status.segmentedRecordings;
        if (seg && (seg.enabled || seg.capturing.length || seg.finishing.length || seg.waitingToMove.length || seg.failed.length)) {
            const names = (rows) => rows.map(r => e(r.title || `recording ${r.id}`)).join(', ');
            const free = Number.isFinite(seg.freeBytes) ? `${(seg.freeBytes / 1024 ** 3).toFixed(1)} GB` : '–';
            html.push(`<h4>Segmented recordings (appdata)</h4><div class="status-metrics">${metric('Recording', e(seg.capturing.length))}${metric('Being finished', e(seg.finishing.length))}${metric('Waiting for the recordings folder', e(seg.waitingToMove.length))}${metric('Failed', e(seg.failed.length))}${metric('Free in appdata', e(free))}</div>`
                + (seg.waitingToMove.length ? `<p class="setting-hint"><span class="status-event status-failure">Waiting</span> ${names(seg.waitingToMove)}: finished, but the recordings folder was not usable; kept in appdata and moved when it is (checked every 15 minutes).</p>` : '')
                + (seg.failed.length ? `<p class="setting-hint"><span class="status-event status-failure">Failed</span> ${names(seg.failed)}: could not be finished; the segments are kept in appdata until the recording is deleted.</p>` : ''));
        }
        const se = status.sportEvents;
        if (se) {
            const stale = se.staleSinceMs ? this.duration(se.staleSinceMs / 1000) : 'fresh';
            html.push(`<h4>Sport event builds</h4><div class="status-metrics">${metric('Builds', e(se.builds ?? 0))}${metric('Last build', ms(se.lastBuildMs))}${metric('Worst loop delay in it', ms(se.lastMaxLoopDelayMs))}${metric('Served list', e(stale))}${se.building ? metric('Building', 'now') : ''}</div>`);
        }
        return html.length ? this.section('Server load and background work', html.join('')) : '';
    }

    renderProviders(providers) {
        const e = (v) => UI.escape(v);
        if (!providers || !providers.length) {
            return this.section('Providers', UI.stateBlock('empty', { title: 'No providers yet', detail: 'Add one in Settings → Providers.' }));
        }
        const stateClass = (state) => {
            if (state === 'down') return 'status-failure';
            if (state === 'half-open') return 'status-warning';
            return 'status-success';
        };
        const expiryText = (prov) => {
            if (!prov.expiresAt) return 'unknown';
            if (prov.expired) return '<span class="status-event status-failure">Expired</span>';
            const days = prov.daysLeft !== undefined ? prov.daysLeft : Math.ceil((prov.expiresAt - Date.now()) / (24 * 60 * 60 * 1000));
            return this.amt(`${UI.date(prov.expiresAt, { year: true })} (${days}d)`);
        };
        // 0288: the role as a hint, and the account only when reading it failed.
        return this.section('Providers', this.table(
            ['Name', 'State', 'Connections', 'In use for', 'Expires'],
            providers.map(p => [
                `${e(p.name)}${p.role === 'backup' ? ' <span class="setting-hint">(backup)</span>' : ''}`,
                `<span class="status-event ${stateClass(p.state)}">${e(StatusPage.STATES[p.state || 'up'] || p.state)}${p.downUntil ? ` until ${this.time(p.downUntil)}` : ''}</span>`
                    + (p.accountOk === false ? ' <span class="status-event status-failure">Account error</span>' : ''),
                this.amt(`${p.connections.used} of ${p.connections.limit}`),
                this.renderUses(p.uses),
                expiryText(p)
            ]),
            'No providers'));
    }

    render(status) {
        return this.parts(status).map(([k, html]) => `<div class="status-part" data-status-section="${k}">${html}</div>`).join('');
    }

    /** R16: the page as [key, html] pairs, one per section, so an unchanged one is not redrawn. */
    parts(status) {
        const e = (v) => UI.escape(v);
        const out = [];
        const add = (key, html) => out.push([key, html]);

        // ---- 0288: always shown: what an admin acts on ----
        add('recorder', this.renderRecorderWarning(status.recorder));
        add('folder', this.renderRecordingsFolderWarning(status.recordingsFolder));
        add('attention', this.renderAttention(status));
        add('restarts', this.renderRestarts(status.crashes));
        const sessions = status.sessions || [];
        const now = status.generatedAt || Date.now();
        add('sessions', this.section('Playing now', this.table(
            ['Who', 'Watching', 'Quality', 'Since', ''],
            sessions.map(s => [
                e(s.ownerName || s.owner || '–'),
                `${e(s.channel)}${s.provider ? ` <span class="setting-hint">(${e(s.provider)})</span>` : ''}`
                    + (s.error ? `<div class="setting-hint">${e(s.error)}</div>` : ''),
                StatusPage.quality(s.height), Number.isFinite(s.uptimeSec) ? this.when(Math.round((now - s.uptimeSec * 1000) / 60000) * 60000) : '–',
                `<button type="button" class="btn btn-sm btn-danger" data-kill-session="${e(s.id)}" title="Stop this stream and free its provider connection">Stop</button>`
            ]),
            'Nothing is playing')
            + (sessions.length > 1 ? '<p><button type="button" class="btn btn-sm btn-danger" data-kill-all>Stop all streams</button></p>' : '')));

        add('providers', this.renderProviders(status.providers));

        const rec = status.recordings || { active: [], upcoming: [] };
        const names = { recording: 'Recording now', scheduled: '' };
        const recRow = (r) => [e(r.title) + (names[r.status] === '' ? '' : ` <span class="setting-hint">${e(names[r.status] || r.status)}</span>`),
            `${this.when(r.programStart)} – ${this.timeShort(r.programEnd)}`, `${e(r.channel || '–')}${r.provider ? ` <span class="setting-hint">(${e(r.provider)})</span>` : ''}`];
        const folder = status.recordingsFolder;
        const space = Number.isFinite(folder?.freeBytes) ? `<p class="setting-hint">${SettingsMenu.size(folder.freeBytes)} free${folder.totalBytes ? ` of ${SettingsMenu.size(folder.totalBytes)}` : ''}</p>` : '';
        add('recordings', this.section('Recordings',
            ((rec.active || []).length ? this.table(['Now', 'When', 'Channel'], rec.active.map(recRow), '') : '')
            + this.table(['Next', 'When', 'Channel'], (rec.upcoming || []).map(recRow), 'Nothing scheduled') + space));

        add('week', this.renderWeek(status));

        add('backups', this.renderBackups(status));

        // ---- everything kept for troubleshooting ----
        add('details', `<p class="status-details-toggle"><button type="button" class="btn btn-sm btn-secondary" data-status-details aria-expanded="${this.showDetails}">${this.showDetails ? 'Hide details' : 'Show details'}</button>`
            + ' <span class="setting-hint">For troubleshooting: recent plays, stream internals, feed lag, server load, sync, catch-up, disk, graphics hardware and what the guide holds.</span></p>');
        if (this.showDetails) this.detailParts(status, add);

        const b = status.build || {};
        add('build', `<p class="setting-hint status-build">${e(b.display || '')}${b.builtAt ? ` · built ${e(UI.dateTime(b.builtAt))}` : ''}${this.mediaToolsText(status.mediaTools)}</p>`);
        return out;
    }

    /** #61 (0366): the ffmpeg and ffprobe the server runs, after the build (" · ffmpeg 9.0.2 · ffprobe 9.0.2 (system)"). */
    mediaToolsText(tools) {
        if (!tools) return '';
        const e = (v) => UI.escape(v);
        const one = (name) => `${name} ${e(tools[name]?.version || 'unknown')}`;
        const origins = [...new Set(['ffmpeg', 'ffprobe'].map(t => tools[t]?.origin).filter(Boolean))];
        return ` · ${one('ffmpeg')} · ${one('ffprobe')}${origins.length ? ` (${e(origins.join(', '))})` : ''}`;
    }

    /** A recent play's reason as shown: #324's `repeating: …` reads "Feed repeating the same clip: …", #332's `placeholder: …` "Provider placeholder: …". */
    reasonText(reason) {
        const text = String(reason || '');
        if (text.startsWith('placeholder: ')) return `Provider placeholder: ${text.slice('placeholder: '.length)}`;
        return text.startsWith('repeating: ') ? `Feed repeating the same clip: ${text.slice('repeating: '.length)}` : text;
    }

    /** #44 (0896): PigTV restarted itself after a crash (data/crashes.jsonl). Shown after one in the last 24 h; with details open, the last one ever. */
    renderRestarts(c) {
        if (!c || !c.lastAt) return '';
        const e = (v) => UI.escape(v);
        const what = `the last at ${e(UI.dateTime(c.lastAt))} (${e(c.lastName || 'Error')})`;
        if (c.last24h > 0) {
            return this.section('Restarts', `<p class="setting-hint">PigTV restarted itself after ${e(c.last24h)} crash${c.last24h === 1 ? '' : 'es'} in the last 24 hours; ${what}. The server log has the error line.</p>`);
        }
        return this.showDetails ? this.section('Restarts', `<p class="setting-hint">No crash in the last 24 hours; ${what}.</p>`) : '';
    }

    /** 0288: what is wrong right now, each as a line of html (its words already escaped). The Settings menu asks too. */
    attentionLines(status) {
        const e = (v) => UI.escape(v);
        const lines = [];
        const now = Date.now();
        for (const src of status.sync || []) {
            for (const f of src.feeds || []) {
                if (!f.error) continue;
                // #42: a held list is not a failure: the last good one is on screen.
                if (f.status === 'held') lines.push(`${e(src.name)}'s ${e(f.type === 'epg' ? 'guide' : 'channel list')} was held ${this.when(f.lastSync)}: ${e(f.error)}`);
                else lines.push(`${e(src.name)}'s ${e(f.type)} sync failed ${this.when(f.lastSync)}: ${e(f.error)}`);
            }
            // #11: a guide about to run out (less than 36 h of programmes ahead).
            if (src.enabled && src.guideUntil && src.guideUntil - now < 36 * 3600e3) {
                const hours = Math.max(0, Math.round((src.guideUntil - now) / 3600e3));
                lines.push(`${e(src.name)}'s guide covers only ${e(hours)} hours ahead (until ${e(UI.dateTime(src.guideUntil))}). Sport pages and recording rules see less until it syncs.`);
            }
        }
        // #61 (0366): a mismatched or missing media tool, which was only in the server log.
        const tools = status.mediaTools;
        if (tools?.mismatch) lines.push(`ffmpeg ${e(tools.ffmpeg?.version)} and ffprobe ${e(tools.ffprobe?.version)} are different versions: the image is not the tested pair.`);
        for (const t of ['ffmpeg', 'ffprobe']) {
            if (tools && tools[t]?.origin === 'unavailable') lines.push(`${t} is not available: plays and recordings that need it fail.`);
        }
        const seg = status.segmentedRecordings;
        if (seg && (seg.waitingToMove || []).length) lines.push(`${e(seg.waitingToMove.length)} finished recording(s) are waiting in appdata for the recordings folder.`);
        if (seg && (seg.failed || []).length) lines.push(`${e(seg.failed.length)} recording(s) could not be finished; their segments are kept in appdata.`);
        return lines;
    }

    /** 0288: things wrong right now that are not in a table above (a provider that failed to sync, recordings stuck in appdata). */
    renderAttention(status) {
        const lines = this.attentionLines(status);
        if (!lines.length) return '';
        return `<div class="settings-section status-section status-warning"><h3>Needs attention</h3>${lines.map(l => `<p class="setting-hint">${l}</p>`).join('')}</div>`;
    }

    /** 0288: the last 7 days in a line, and the lists only when they have something in them. */
    renderWeek(status) {
        const e = (v) => UI.escape(v);
        const ix = status.interruptions;
        const problems = status.recentProblems || [];
        const flaky = status.leastReliable || [];
        let line = '';
        if (ix) {
            const secs = (v) => (v === null || v === undefined ? '–' : `${Math.round(v)} s`);
            line = ix.count === 0
                ? `No stream was lost mid-play in the last ${ix.days} days (${e(ix.watchedHours)} h watched).`
                : `${e(ix.count)} lost mid-play in the last ${ix.days} days over ${e(ix.watchedHours)} h watched`
                    + `${ix.perHour === null ? '' : ` (${e(ix.perHour)} per hour)`}; ${e(ix.recovered)} came back, `
                    + `typically in ${secs(ix.medianRecoverSec)}, at worst ${secs(ix.worstRecoverSec)}.`;
        }
        const body = (line ? `<p class="setting-hint">${line}</p>` : '')
            + (problems.length ? `<h4>Recent problems</h4>` + this.table(
                ['Programme', 'Channel', 'Status', 'Time', 'Reason'],
                problems.map(r => [
                    e(r.title), e(r.channel || '–'),
                    `<span class="status-event status-failure">${e(r.status === 'missed' ? 'Missed' : 'Failed')}</span>`,
                    `${this.when(r.programStart)} – ${this.timeShort(r.programEnd)}`,
                    e(r.error || '')
                ]), '') : '')
            + (flaky.length ? `<h4>Least reliable channels</h4>` + this.table(
                ['Channel', 'Attempts', 'Failures', 'Stalls', 'Watched', 'Median first picture', 'Health'],
                flaky.map(ch => [
                    e(ch.name), this.amt(e(ch.attempts)), this.amt(e(ch.failures)),
                    ch.stallsPerHour !== null && ch.stallsPerHour !== undefined ? `${e(ch.stalls)} (${Number(ch.stallsPerHour).toFixed(1)}/h)` : e(ch.stalls ?? 0),
                    ch.watchedMin !== null && ch.watchedMin !== undefined ? this.amt(`${Math.round(ch.watchedMin)} min`) : '–',
                    ch.medianFirstPictureSec !== null && ch.medianFirstPictureSec !== undefined ? `${Number(ch.medianFirstPictureSec).toFixed(1)}s` : '–',
                    (ch.health === 'flaky' ? '<span class="status-event status-failure">Flaky</span>' : e(ch.health || '–'))
                        + (ch.blank ? ' <span class="status-event status-failure">Blank picture</span>' : '')
                        + (ch.placeholder ? ' <span class="status-event status-failure">Provider placeholder</span>' : '')
                ]), '') : '')
            + (!problems.length && !flaky.length ? '<p class="setting-hint">No missed or failed recordings, and no failed starts or stalls in the last 7 days.</p>' : '');
        return this.section('Last 7 days', body);
    }

    /** 0288: the troubleshooting sections, shown under "Show details". */
    detailParts(status, add) {
        const e = (v) => UI.escape(v);

        // Recent plays
        // #268: 'av-desync' is the player's "Sound out of step" mark on the play
        const label = { 'play-start': 'Started', 'play-end': 'Ended', failure: 'Failed', relay: 'Recovery', 'av-desync': 'Sound out of step' };
        add('plays', this.section('Recent plays', this.table(
            ['Time', 'Event', 'Channel', 'Device', 'Start', 'First picture', 'Detail'],
            (status.events || []).map(ev => [
                this.time(ev.at),
                `<span class="status-event status-${e(ev.type)}">${e(label[ev.type] || ev.type)}</span>`,
                e(ev.channel || 'unknown'), e(ev.ownerName || ev.owner || '–'), e(ev.start || '–'),
                ev.firstPictureSec !== null && ev.firstPictureSec !== undefined ? this.amt(`${ev.firstPictureSec.toFixed(1)}s`) : '–',
                ev.type === 'av-desync' ? e(ev.reason || '–')
                    : ev.type === 'failure' || ev.type === 'relay' ? e(this.reasonText(ev.reason))
                    : ev.type === 'play-end' ? `watched ${this.duration(ev.watchedSec)}, ${ev.stalls ?? 0} stall${ev.stalls === 1 ? '' : 's'}`
                        : e([ev.strategy, ev.videoMode].filter(Boolean).join(', '))
            ]),
            'No plays since the server started')));

        // #36 (0487): where starts go (the Apple client's phases), over the recent plays that carry them
        const st = status.startTiming;
        if (st && st.plays) {
            const s = (v) => (v === null || v === undefined ? '–' : this.amt(`${Number(v).toFixed(1)}s`));
            add('start-timing', this.section(`Where starts go (last ${e(st.plays)} plays)`, this.table(
                ['Step', 'Median', 'Slowest 10 %', 'Plays'],
                st.steps.map(r => [e(r.label), s(r.median), s(r.p90), e(r.count)]), '')));
        }

        // Streams in detail: the session internals and in-stream recovery
        const sessions = status.sessions || [];
        add('streams', this.section('Streams in detail', (sessions.length ? this.table(
            ['Channel', 'Video / audio', 'Segments', 'Idle', 'ffmpeg'],
            sessions.map(s => [
                e(s.channel), `${e(s.video)} / ${e(s.audio)}`, e(s.segmentType || '–'), this.duration(s.idleSec),
                `${e(s.ffmpeg)}${s.error ? `<div class="setting-hint">${e(s.error)}</div>` : ''}`
            ]), '') : '') + this.renderRelay(status.relay)));

        // Interruptions (0188): each one, the measure any recovery change is judged against.
        const ix = status.interruptions;
        if (ix) {
            add('interruptions', this.section('Interruptions', this.table(
                ['When', 'Channel', 'Provider', 'What happened', 'After playing', 'Back in'],
                (ix.recent || []).map(r => [
                    this.when(r.at), e(r.channel || '–'), e(r.provider || '–'),
                    (r.reason ? `<span class="setting-hint">${e(r.reason)}</span> ` : '') + e(r.how === 'stall' ? 'Stopped sending' : r.how === 'timestamps' ? 'Timestamps broke after a reconnect' : (r.providerReason ? 'Provider dropped it' : 'Stream ended')),
                    this.duration(r.playedSec),
                    r.recoverSec === null ? '<span class="status-event status-failure">Not recovered</span>'
                        : `${this.amt(`${e(r.recoverSec)} s`)}${r.recoveredProvider && r.recoveredProvider !== r.provider ? ` <span class="setting-hint">(on ${e(r.recoveredProvider)})</span>` : ''}`
                ]),
                'None in the last 7 days')));
        }

        // R7 data (0287): each channel's worst lag behind real time, per provider.
        add('feedlag', this.renderFeedLag(status.feedLag));

        add('health', this.renderHealth(status));
        add('fixtures', this.renderSportFixtures(status.sportFixtures));

        add('sync', this.section('Sync', this.table(
            ['Provider', 'Type', 'Feed', 'Status', 'Last sync', 'Error'],
            (status.sync || []).flatMap(src => (src.feeds && src.feeds.length ? src.feeds : [{ type: '–', status: 'never synced' }]).map(f => [
                `${e(src.name)}${src.enabled ? '' : ' <span class="setting-hint">(disabled)</span>'}`, e(src.type), e(f.type), e(f.status || '–'),
                this.when(f.lastSync), e(f.error || '')
            ])),
            'No providers')));

        // Plan B1: does any provider offer catch-up (Xtream tv_archive)? Only once it is known.
        const catchup = Array.isArray(status.catchup) ? status.catchup : [];
        if (catchup.length) {
            add('catchup', this.section('Catch-up (provider archive)', this.table(['Provider', 'Streams', 'With archive', 'Longest'],
                catchup.map(c => [e(c.provider || `#${c.sourceId}`), e(c.streams), e(c.withArchive || 0), c.maxDays ? `${e(c.maxDays)} days` : '–']), '')));
        }
        const disk = status.disk || {};
        const diskRow = (name, d) => [e(name), d && d.available ? this.bytes(d.freeBytes) : 'unavailable', d && d.available ? this.bytes(d.totalBytes) : '–'];
        add('disk', this.section('Disk', this.table(['Volume', 'Free', 'Size'],
            [diskRow('Transcode cache', disk.transcodeCache), diskRow('Recordings', disk.recordings)], '')));
    }

    /**
     * R12: the database copies: the newest one, and every one of them with the details. On the same disk as the database: no
     * protection against losing it. #45 (0898): the newest as a download (a warning first, see downloadBackup()).
     */
    renderBackups(status) {
        const e = (v) => UI.escape(v);
        const backups = Array.isArray(status.backups) ? status.backups : [];
        const size = (b) => (b.bytes == null ? '–' : this.bytes(b.bytes));
        const newest = backups[0];
        const summary = newest ? `<p class="setting-hint">Newest: ${this.amt(e(UI.dateTime(newest.at)))}${newest.bytes == null ? '' : `, ${size(newest)}`} · ${this.amt(e(backups.length))} kept</p>`
            : UI.stateBlock('empty', 'No backups yet. One is taken before a new build\'s migrations and once a day.');
        return this.section('Database backups', summary + this.backupStateText(status.backupState)
            + (this.showDetails && newest ? this.table(['Copy', 'Why', 'When', 'Size'], backups.map(b => [e(b.file), e(b.reason), this.amt(e(UI.dateTime(b.at))), size(b)]), '') : '')
            + (newest ? '<p><button type="button" class="btn btn-sm btn-secondary" data-backup-download>Download newest backup</button></p>' : ''));
    }

    /** #43 (0897): a nightly copy waiting for plays and recordings, the last one late, forced or failed. */
    backupStateText(st) {
        if (!st) return '';
        const e = (v) => UI.escape(v);
        const lines = [];
        if (st.deferredSince) lines.push(`The nightly copy is waiting for plays and recordings to end (due since ${e(UI.dateTime(st.deferredSince))}; it runs anyway after ${e(Math.round((st.deferCapMin || 360) / 60))} h).`);
        const run = st.lastRun;
        if (run && run.late) lines.push(`The last nightly copy ran ${e(run.waitedMin)} min late${run.forced ? ', while something played' : ''}${run.ok === false ? ' and failed' : ''}.`);
        if (st.lastFailure) lines.push(`The last backup attempt failed at ${e(UI.dateTime(st.lastFailure.at))} (${e(st.lastFailure.code)}): ${st.lastFailure.leftBehind ? 'its file could not be removed and was left in the backups folder (never listed or used, removed after 7 days)' : 'nothing of it was kept'}, and older copies are untouched.`);
        if (st.retryAt) lines.push(`It failed; the next try is at ${e(UI.dateTime(st.retryAt))}.`);
        return lines.map(l => `<p class="setting-hint">${l}</p>`).join('');
    }

    /** R7 data (0287): per channel and provider over 30 days, worst lag first, against the reconnect limit. */
    renderFeedLag(lag) {
        const e = (v) => UI.escape(v);
        const rows = lag && Array.isArray(lag.channels) ? lag.channels : null;
        if (!rows) return '';
        return this.section('Feed lag (30 days)',
            `<p class="setting-hint">How far each shared feed fell behind real time at worst.${lag.limitSec ? ` Default reconnect limit: ${e(lag.limitSec)} s; each channel/provider adapts up to 28 s.` : ''}</p>`
            + this.table(['Channel', 'Provider', 'Watched', 'Worst lag', 'Current limit', 'Reconnects (for lag)', 'Last'],
                rows.map(r => [e(r.channel || 'A channel'), e(r.provider || '–'), this.amt(`${e(r.hours)} h`),
                    this.amt(`${e(r.worstBehindSec)} s`), this.amt(`${e(r.limitSec ?? lag.limitSec)} s`), this.amt(`${e(r.reconnects)} (${e(r.lagReconnects)})`), this.when(r.lastAt)]),
                'Nothing yet: a feed is recorded when its shared connection closes after a minute or more.'));
    }
}

StatusPage.STATES = { up: 'Up', down: 'Down', 'half-open': 'Trying again' };
StatusPage.DETAILS_KEY = 'pigtv.statusDetails';
// #45: shown before a backup is downloaded; the confirm must be clicked.
StatusPage.BACKUP_WARNING = 'This backup contains your providers\' logins (user names and passwords) and everything else PigTV stores. '
    + 'Anyone with the file can use your provider accounts: keep it private and delete it when you are done. Download it?';

/** A stream's picture height in the words used wherever a quality is named (S17). */
StatusPage.quality = (height) => (!height ? '–' : height >= 2000 ? '4K' : height >= 700 ? `HD ${height}` : 'SD');

window.StatusPage = StatusPage;
