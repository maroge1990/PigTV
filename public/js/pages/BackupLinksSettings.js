/**
 * Settings -> Backup links (0172, multi-provider brief 2.9). Admin only.
 *
 * The review page for the links between the primary's visible channels and each backup
 * provider's channels (GET /api/links, /api/links/summary; PUT /api/links/:id; POST
 * /api/links, /api/links/approve-pending, /api/links/relink). One row per primary channel, a
 * column per backup showing its rank-1 link (name, how it was found, status) with Approve /
 * Reject / Undo; the other candidates (and rejected ones) are under "more". Paged, 100 a page.
 * A stream address is never in these responses and is never shown. LinkFormat holds the pure
 * helpers (tested without a DOM).
 */

const LinkFormat = {
    PAGE_SIZE: 100,

    STATUS_LABELS: { auto: 'Auto', pending: 'Needs review', approved: 'Approved', manual: 'Manual', rejected: 'Rejected', broken: 'Broken' },
    METHOD_LABELS: { 'raw-name': 'same raw name', 'raw-epg': 'same raw guide id', exact: 'same guide id', number: 'channel number', name: 'same name', manual: 'picked by hand', sibling: 'own backup feed' },

    statusLabel: (s) => LinkFormat.STATUS_LABELS[s] || String(s || ''),
    methodLabel: (m) => LinkFormat.METHOD_LABELS[m] || String(m || ''),

    /** The CSS modifier for a status badge: used links are ok, waiting ones warn, dead ones are bad. */
    badgeClass(status) {
        if (status === 'auto' || status === 'approved' || status === 'manual') return 'ok';
        if (status === 'pending') return 'warn';
        if (status === 'rejected' || status === 'broken') return 'bad';
        return 'none';
    },

    /** What a link was made to, when its provider has renamed that channel or changed its guide id since (#581): it needs approving again. */
    changeText(link) {
        const was = link && link.changedFrom;
        if (!was) return '';
        if (was.name !== link.name) return `Was "${was.name}", now "${link.name}"`;
        return `Guide id was ${was.tvgId || 'empty'}, now ${link.tvgId || 'empty'}`;
    },

    /** Which decision buttons a link gets: [{ action, status, label }]. A broken link's stream is gone, so it can only be rejected. */
    actions(link) {
        const approve = { action: 'approve', status: 'approved', label: 'Approve' };
        const reject = { action: 'reject', status: 'rejected', label: 'Reject' };
        const undo = { action: 'undo', status: 'pending', label: 'Undo' };
        switch (link && link.status) {
            case 'auto': case 'pending': return [approve, reject];
            case 'approved': case 'manual': return link.changedFrom ? [approve, undo, reject] : [undo, reject];
            case 'rejected': return [undo];
            case 'broken': return [reject];
            default: return [];
        }
    },

    /** { first, last, page, pages, hasPrev, hasNext } for "Showing 101-200 of 987". */
    pageInfo(total, offset, limit = LinkFormat.PAGE_SIZE) {
        const pages = Math.max(1, Math.ceil(total / limit));
        const page = Math.min(pages, Math.floor(offset / limit) + 1);
        return {
            first: total === 0 ? 0 : offset + 1,
            last: Math.min(total, offset + limit),
            page, pages,
            hasPrev: offset > 0,
            hasNext: offset + limit < total
        };
    },

    /** The filters the page holds -> the ones GET /api/links takes (empty ones dropped). */
    apiFilters(f) {
        const out = {};
        if (f.search && f.search.trim()) out.search = f.search.trim();
        if (f.categoryId) out.categoryId = f.categoryId;
        if (f.status) out.status = f.status;
        if (f.unlinked) out.unlinked = true;
        if (f.backupSourceId) out.backupSourceId = f.backupSourceId;
        return out;
    },

    /** The columns: backups by priority, then the primary's own backup feeds (siblings) when it has any. */
    columns(summary) {
        const providers = (summary && summary.providers) || [];
        const backups = providers.filter(p => p.role === 'backup')
            .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999) || a.backupSourceId - b.backupSourceId);
        const siblings = providers.filter(p => p.role === 'sibling' && Object.values(p.counts || {}).some(n => n > 0));
        return [...backups, ...siblings];
    },

    /** A channel's links at one provider: { top: rank 1 | null, more: the rest, rejected and broken last }. */
    linksAt(channel, backupSourceId) {
        const mine = (channel.links || []).filter(l => l.backupSourceId === backupSourceId).sort((a, b) => a.rank - b.rank);
        const top = mine.find(l => l.rank === 1 && l.status !== 'rejected' && l.status !== 'broken') || null;
        return { top, more: mine.filter(l => l !== top) };
    },

    /** The status line above the table: "3 of 987 channels need review at Trex" style counts for the summary table. */
    countsRow(p) {
        const c = p.counts || {};
        return ['auto', 'pending', 'approved', 'manual', 'rejected', 'broken'].map(s => (c[s] || 0) + (s === 'pending' ? p.changed || 0 : 0));
    }
};

class BackupLinksSettings {
    constructor() {
        this.summary = null;
        this.channels = [];
        this.total = 0;
        this.offset = 0;
        this.filters = { search: '', categoryId: '', status: '', unlinked: false, backupSourceId: '' };
        this.categories = [];
        this.stale = true;   // reload when the tab is next opened
        this.token = 0;
        this.pick = null;    // the open manual pick: { channel, provider }

        const tab = document.getElementById('tab-backuplinks');
        tab?.addEventListener('click', (e) => {
            const button = e.target?.closest?.('button[data-links-action]');
            if (button) this.act(button.dataset.linksAction, button);
        });
        document.getElementById('links-search')?.addEventListener('input', UI.debounce((e) => { this.filters.search = e.target.value; this.reload(0); }, 300));
        for (const [id, key] of [['links-category', 'categoryId'], ['links-status', 'status'], ['links-provider', 'backupSourceId']]) {
            document.getElementById(id)?.addEventListener('change', (e) => { this.filters[key] = e.target.value; this.reload(0); });
        }
        document.getElementById('links-unlinked')?.addEventListener('change', (e) => { this.filters.unlinked = e.target.checked; this.reload(0); });
    }

    /** Providers or links changed elsewhere: reload next time the tab opens. */
    invalidate() { this.stale = true; }

    setStatus(text, isError = false) {
        const status = document.getElementById('links-status-text');
        if (!status) return;
        status.textContent = text;
        status.classList.toggle('error', isError);
    }

    async load() {
        const table = document.getElementById('links-list');
        try {
            const [summary, categories] = await Promise.all([API.links.summary(), API.library.categories().catch(() => [])]);
            this.summary = summary;
            this.categories = Array.isArray(categories) ? categories : [];
            this.renderSummary();
            this.renderFilters();
            this.stale = false;
            await this.reload(this.offset);
        } catch (err) {
            console.error('Backup links failed to load:', err);
            UI.setState(table, 'error', 'The backup links could not be loaded.', { run: () => this.load() }, { colspan: LinkFormat.columns(this.summary).length + 1 });
        }
    }

    /** Fetch the page at `offset` with the current filters. */
    async reload(offset = this.offset) {
        const mine = ++this.token;
        const table = document.getElementById('links-list');
        try {
            const res = await API.links.list(LinkFormat.apiFilters(this.filters), offset, LinkFormat.PAGE_SIZE);
            if (mine !== this.token) return;
            this.channels = res.channels || [];
            this.total = res.total || 0;
            this.offset = res.offset ?? offset;
            // A page that emptied after decisions (or a filter change): go back to the last real page.
            if (this.channels.length === 0 && this.total > 0 && this.offset >= this.total) {
                return this.reload(Math.max(0, (Math.ceil(this.total / LinkFormat.PAGE_SIZE) - 1) * LinkFormat.PAGE_SIZE));
            }
            this.renderTable();
        } catch (err) {
            console.error('Backup link channels failed to load:', err);
            if (mine === this.token) UI.setState(table, 'error', 'The channels could not be loaded.', { run: () => this.reload(offset) }, { colspan: LinkFormat.columns(this.summary).length + 1 });
        }
    }

    // ---- rendering ------------------------------------------------------

    renderSummary() {
        const e = ProviderFormat.esc;
        const el = document.getElementById('links-summary');
        if (!el) return;
        const providers = (this.summary && this.summary.providers) || [];
        if (providers.length === 0) {
            UI.setState(el, 'empty', { title: 'No backup provider yet',
                detail: 'Add one in Settings → Providers: the first card is the primary, every card below it is a backup.' });
            return;
        }
        el.innerHTML = `
            <p class="setting-hint"><span class="pig-amount">${(this.summary.linkable ?? 0).toLocaleString()}</span> of <span class="pig-amount">${(this.summary.channels ?? 0).toLocaleString()}</span> visible channels can be linked (event and pay-per-view slots never are).</p>
            <div class="user-list-container"><table class="user-table status-table"><thead><tr>
                <th>Provider</th><th>Auto</th><th>Needs review</th><th>Approved</th><th>Manual</th><th>Rejected</th><th>Broken</th><th>Channels linked</th><th>Without a link</th>
            </tr></thead><tbody>${providers.map(p => `<tr>
                <td>${e(p.role === 'sibling' ? `${p.name} (its own backup feeds)` : p.name)}${p.enabled === false ? ' <span class="setting-hint inline">disabled</span>' : ''}</td>
                ${LinkFormat.countsRow(p).map(n => `<td><span class="pig-amount">${n.toLocaleString()}</span></td>`).join('')}
                <td><span class="pig-amount">${(p.linked ?? 0).toLocaleString()}</span></td><td><span class="pig-amount">${(p.unlinked ?? 0).toLocaleString()}</span></td>
            </tr>`).join('')}</tbody></table></div>`;
    }

    renderFilters() {
        const e = ProviderFormat.esc;
        const cat = document.getElementById('links-category');
        if (cat) {
            cat.innerHTML = '<option value="">All categories</option>' + this.categories
                .map(c => `<option value="${e(c.id)}">${e(c.name)}</option>`).join('');
            cat.value = this.filters.categoryId;
        }
        const prov = document.getElementById('links-provider');
        if (prov) {
            prov.innerHTML = '<option value="">Any provider</option>' + LinkFormat.columns(this.summary)
                .map(p => `<option value="${p.backupSourceId}">${e(p.name)}</option>`).join('');
            prov.value = this.filters.backupSourceId;
        }
        this.renderBulk();
    }

    /** "Approve all pending in <category>", one button per backup, only once a category is chosen. */
    renderBulk() {
        const e = ProviderFormat.esc;
        const el = document.getElementById('links-bulk');
        if (!el) return;
        const cat = this.categories.find(c => String(c.id) === String(this.filters.categoryId));
        if (!cat) { el.innerHTML = ''; return; }
        const backups = LinkFormat.columns(this.summary).filter(p => p.role === 'backup');
        el.innerHTML = `<span class="setting-hint inline">Approve all pending in ${e(cat.name)}:</span>
            ${backups.map(p => `<button type="button" class="btn btn-sm btn-secondary" data-links-action="approve-category" data-backup="${p.backupSourceId}">${e(p.name)}</button>`).join('')}
            ${backups.length > 1 ? '<button type="button" class="btn btn-sm btn-secondary" data-links-action="approve-category" data-backup="">All backups</button>' : ''}`;
    }

    linkHtml(l, compact) {
        const e = ProviderFormat.esc;
        const change = LinkFormat.changeText(l);
        const buttons = LinkFormat.actions(l).map(a =>
            `<button type="button" class="btn btn-sm btn-secondary link-btn ${a.action}" data-links-action="decide" data-id="${l.id}" data-status="${a.status}">${a.label}</button>`).join('');
        return `<div class="link-item${compact ? ' compact' : ''}">
            <div class="link-name">${e(l.name || 'Channel no longer listed')}</div>
            ${change ? `<div class="setting-hint">${e(change)}. Until you approve it again, a recording won't use it while the channel is missing.</div>` : ''}
            <div class="link-meta"><span class="link-badge ${LinkFormat.badgeClass(change ? 'pending' : l.status)}">${e(LinkFormat.statusLabel(change ? 'pending' : l.status))}</span>
                <span class="setting-hint inline">${e(LinkFormat.methodLabel(l.method))}${l.category ? ` · ${e(l.category)}` : ''}</span></div>
            <div class="link-buttons">${buttons}</div>
        </div>`;
    }

    cellHtml(channel, col, index) {
        const { top, more } = LinkFormat.linksAt(channel, col.backupSourceId);
        const pick = col.role === 'backup'
            ? `<button type="button" class="btn btn-sm btn-secondary link-btn" data-links-action="pick" data-channel="${index}" data-backup="${col.backupSourceId}">Pick…</button>` : '';
        const rest = more.length
            ? `<details class="link-more"><summary>${more.length} more</summary>${more.map(l => this.linkHtml(l, true)).join('')}</details>` : '';
        if (!top) {
            const why = channel.event ? 'Event slot' : 'No match';
            return `<td><div class="setting-hint">${why}</div>${pick}${rest}</td>`;
        }
        return `<td>${this.linkHtml(top, false)}${pick}${rest}</td>`;
    }

    renderTable() {
        const e = ProviderFormat.esc;
        const head = document.getElementById('links-head');
        const list = document.getElementById('links-list');
        if (!head || !list) return;
        const cols = LinkFormat.columns(this.summary);
        head.innerHTML = `<tr><th>Channel</th>${cols.map(c => `<th>${e(c.role === 'sibling' ? 'Own backup feed' : c.name)}</th>`).join('')}</tr>`;
        if (cols.length === 0) {
            UI.setState(list, 'empty', { title: 'No backup provider to link to', detail: 'Add a second provider in Settings → Providers.' }, null, { colspan: 1 });
        } else if (this.channels.length === 0) {
            UI.setState(list, 'empty', { title: 'No channels match', detail: 'Try a different search or filter.' }, null, { colspan: cols.length + 1 });
        } else {
            list.innerHTML = this.channels.map((c, i) => `<tr class="links-row">
                <td class="link-channel"><strong>${c.number ? `${e(c.number)} ` : ''}${e(c.name)}</strong>
                    <div class="setting-hint">${e(c.categoryName || '')}${c.tvgId ? ` · ${e(c.tvgId)}` : ''}</div></td>
                ${cols.map(col => this.cellHtml(c, col, i)).join('')}
            </tr>`).join('');
        }
        const info = LinkFormat.pageInfo(this.total, this.offset);
        const pager = document.getElementById('links-pager');
        if (pager) {
            pager.innerHTML = this.total === 0 ? '' : `
                <button type="button" class="btn btn-sm btn-secondary" data-links-action="prev"${info.hasPrev ? '' : ' disabled'}>&larr; Previous</button>
                <span class="setting-hint inline">${info.first.toLocaleString()}-${info.last.toLocaleString()} of ${this.total.toLocaleString()} channels (page ${info.page} of ${info.pages})</span>
                <button type="button" class="btn btn-sm btn-secondary" data-links-action="next"${info.hasNext ? '' : ' disabled'}>Next &rarr;</button>`;
        }
        this.renderBulk();
    }

    // ---- actions --------------------------------------------------------

    async act(action, button) {
        if (action === 'prev') return this.reload(Math.max(0, this.offset - LinkFormat.PAGE_SIZE));
        if (action === 'next') return this.reload(this.offset + LinkFormat.PAGE_SIZE);
        if (action === 'decide') return this.decide(Number(button.dataset.id), button.dataset.status, button);
        if (action === 'relink') return this.relink(button);
        if (action === 'approve-category') return this.approveCategory(button.dataset.backup ? Number(button.dataset.backup) : null, button);
        if (action === 'pick') return this.openPick(this.channels[Number(button.dataset.channel)], Number(button.dataset.backup));
    }

    async refreshAfterChange() {
        // The counts change with every decision; the page itself is fetched again so it shows the server's ranking.
        try { this.summary = await API.links.summary(); this.renderSummary(); } catch { /* keep the old counts */ }
        await this.reload(this.offset);
    }

    async decide(id, status, button) {
        if (button) button.disabled = true;
        this.setStatus('Saving…');
        try {
            await API.links.setStatus(id, status);
            await this.refreshAfterChange();
            this.setStatus('');
        } catch (err) {
            if (button) button.disabled = false;
            this.setStatus(UI.errorText(err, 'The decision was not saved.'), true);
        }
    }

    async approveCategory(backupSourceId, button) {
        const cat = this.categories.find(c => String(c.id) === String(this.filters.categoryId));
        if (!cat) return;
        const provider = backupSourceId ? LinkFormat.columns(this.summary).find(p => p.backupSourceId === backupSourceId)?.name : 'every backup';
        // #276 (C12): no question. The server cannot take an approval back, so the call waits for the end of the 10 s
        // notice and Undo cancels it before anything is sent.
        if (button) button.disabled = true;
        this.setStatus(`Approving every pending link in ${cat.name} for ${provider}…`);
        UI.undoable(`Approving every pending link in ${cat.name} for ${provider}.`, {
            undo: () => { this.setStatus(''); if (button) button.disabled = false; },
            failText: 'The pending links were not approved.',
            focus: { undo: button }, // the button stays disabled while the approval is sent: focus then goes to the heading
            // Sent once (UI.undoable), always with keepalive: when the notice ends, or at once if the page goes first.
            commit: async (ctl = {}) => {
                try {
                    const res = await API.links.approvePending(cat.id, backupSourceId, { keepalive: true });
                    if (ctl.leaving ?? ctl.keepalive) return;
                    await this.refreshAfterChange();
                    this.setStatus(`Approved ${res.approved ?? 0} link${res.approved === 1 ? '' : 's'}`);
                } catch (err) {
                    this.setStatus(UI.errorText(err, 'The pending links were not approved.'), true);
                } finally {
                    if (button) button.disabled = false;
                }
            }
        });
    }

    async relink(button) {
        if (button) button.disabled = true;
        this.setStatus('Relinking (this can take a little while)…');
        try {
            const res = await API.links.relink();
            await this.load();
            this.setStatus(res && res.skipped ? 'Nothing to relink: no enabled backup provider' : 'Relinked');
        } catch (err) {
            this.setStatus(UI.errorText(err, 'The channels could not be relinked.'), true);
        }
        if (button) button.disabled = false;
    }

    // ---- manual pick ----------------------------------------------------

    openPick(channel, backupSourceId) {
        const col = LinkFormat.columns(this.summary).find(p => p.backupSourceId === backupSourceId);
        if (!channel || !col) return;
        this.pick = { channel, provider: col, token: 0 };
        const dialog = UI.dialog.create({ title: `Link ${channel.name} to a ${col.name} channel`, onClose: () => { this.pick = null; this.pickDialog = null; } });
        this.pickDialog = dialog;
        dialog.body.innerHTML = `
            <p class="setting-hint">Search ${ProviderFormat.esc(col.name)}'s channels by name, category or guide id, then pick the one that is the same channel. Your pick is used at once and kept across syncs.</p>
            <div class="search-wrapper"><input type="text" id="links-pick-search" class="search-input" placeholder="Search ${ProviderFormat.esc(col.name)}…" value="${ProviderFormat.esc(channel.name)}"></div>
            <div id="links-pick-results" class="links-pick-results">${UI.stateBlock('loading', 'Searching…')}</div>
            <div id="links-pick-error" class="lineup-status error"></div>`;
        dialog.open();
        const input = document.getElementById('links-pick-search');
        input.addEventListener('input', UI.debounce(() => this.searchPick(input.value), 300));
        document.getElementById('links-pick-results').addEventListener('click', (e) => {
            const b = e.target?.closest?.('button[data-stream]');
            if (b) this.choose(b.dataset.stream);
        });
        input.focus();
        this.searchPick(input.value);
    }

    async searchPick(query) {
        const pick = this.pick;
        if (!pick) return;
        const mine = ++pick.token;
        const box = document.getElementById('links-pick-results');
        try {
            const rows = await API.sources.backupChannels(pick.provider.backupSourceId, query, 50);
            if (this.pick !== pick || mine !== pick.token || !box) return;
            const e = ProviderFormat.esc;
            box.innerHTML = rows.length
                ? rows.map(r => `<button type="button" class="links-pick-row" data-stream="${e(r.stream_id)}">
                    <span>${e(r.name)}</span><span class="setting-hint inline">${e(r.category_name || '')}${r.overlay_tvg_id || r.tvg_id ? ` · ${e(r.overlay_tvg_id || r.tvg_id)}` : ''}</span></button>`).join('')
                : UI.stateBlock('empty', { title: 'No channels match', detail: 'Try a shorter search, or part of the guide id.' });
        } catch (err) {
            console.error('Backup channel search failed:', err);
            if (this.pick === pick) UI.setState(box, 'error', 'The search could not be finished.', { run: () => this.searchPick(query) });
        }
    }

    async choose(streamId) {
        const pick = this.pick;
        if (!pick) return;
        const error = document.getElementById('links-pick-error');
        if (error) error.textContent = '';
        try {
            await API.links.addManual(pick.channel.sourceId, pick.channel.key, pick.provider.backupSourceId, streamId);
            this.pickDialog?.close();
            this.pick = null;
            await this.refreshAfterChange();
            this.setStatus(`Linked ${pick.channel.name} to ${pick.provider.name}`);
        } catch (err) {
            if (error) error.textContent = UI.errorText(err, 'The link was not saved.');
        }
    }
}

window.LinkFormat = LinkFormat;
window.BackupLinksSettings = BackupLinksSettings;
