/**
 * Settings -> Providers (0172, multi-provider brief 2.9; one section since 0182). Admin only.
 *
 * One card per provider, every card the same: its account as the provider reports it (status,
 * expiry, connections), its sync state, and one form (name, login or M3U address, guide
 * address, channel ID list). The order of the cards is the whole of the roles: the first is
 * the primary, whose channels and guide are shown; the rest are backups tried in that order.
 * Uses GET /api/sources/providers, /api/sources/status, /api/sources/:id (the form),
 * /api/sources/:id/account (and POST .../account/check), POST/PUT/DELETE /api/sources,
 * PUT /api/sources/order, POST .../sync, .../toggle, .../test, and POST /api/sources/test (#330: a new provider's
 * details are tested first; it is saved, and synced, only after a pass or the admin's "Save anyway").
 *
 * ProviderFormat holds the pure helpers (tested without a DOM).
 */

const ProviderFormat = {
    esc(value) { return UI.escape(value); },

    /** Server text is client-safe already; this is belt and braces so no address or login is ever shown. */
    safeText(value) {
        return String(value ?? '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]');
    },

    /** "Tue 30 Mar 2027", in local time (the account's end is an instant): the app's one date format, the year always written. */
    formatDate(ms) {
        return UI.date(ms, { year: true });
    },

    /** The card's type badge: "Xtream" or "M3U". */
    typeLabel(type) { return type === 'm3u' ? 'M3U' : 'Xtream'; },

    /** { text, level } for the expiry the account reports: "Tue 30 Mar 2027" (+ " · 5 days left" / " · expired"). */
    formatExpiry(effective, now = Date.now()) {
        const at = effective?.expiresAt;
        if (!Number.isFinite(at)) return { text: 'Not reported by the provider', level: 'none' };
        const text = ProviderFormat.formatDate(at);
        const days = Math.ceil((at - now) / 86400000);
        if (at < now) return { text: `${text} · expired`, level: 'expired' };
        if (days <= 7) return { text: `${text} · ${days} day${days === 1 ? '' : 's'} left`, level: 'soon' };
        return { text, level: 'ok' };
    },

    /** "1 of 2 in use", or "limit 1 (assumed)" when the account does not say. */
    formatConnections(account, effective) {
        const limit = effective?.limit ?? 1;
        const known = Number.isInteger(account?.maxConnections) && account.maxConnections > 0;
        if (account && Number.isInteger(account.activeCons)) return `${account.activeCons} of ${limit} in use${known ? '' : ' (limit assumed)'}`;
        return `limit ${limit}${known ? '' : ' (assumed)'}`;
    },

    /** "5 minutes ago", "3 hours ago", else the date. */
    ago(ms, now = Date.now()) {
        if (!Number.isFinite(ms)) return 'never';
        const mins = Math.floor((now - ms) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
        const hours = Math.floor(mins / 60);
        if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
        const days = Math.floor(hours / 24);
        return `${days} day${days === 1 ? '' : 's'} ago`;
    },

    /** The sync_status row of a source ('all'), as { text, level }. */
    formatSync(row, now = Date.now()) {
        if (!row) return { text: 'Not synced yet', level: 'none' };
        // #63: the row's time is when this sync started, so a long first sync says how long it has been going.
        if (row.status === 'syncing') {
            return { text: Number.isFinite(row.last_sync) ? `Syncing… started ${ProviderFormat.ago(row.last_sync, now)}` : 'Syncing…', level: 'busy' };
        }
        // #42: a much smaller list from the provider is held; the last good one stays.
        if (row.status === 'held') {
            return { text: `${row.error ? ProviderFormat.safeText(row.error) : 'Held: the last good list is kept'} (${ProviderFormat.ago(row.last_sync, now)})`, level: 'soon', held: true };
        }
        if (row.status === 'error') {
            return { text: `Failed ${ProviderFormat.ago(row.last_sync, now)}${row.error ? `: ${ProviderFormat.safeText(row.error)}` : ''}`, level: 'error' };
        }
        return { text: `Synced ${ProviderFormat.ago(row.last_sync, now)}`, level: 'ok' };
    },

    /**
     * #63: the wait before poll `n` (from 0) of a running sync: every 3 s for the first minute, then a little longer
     * each time, up to 15 s. A first sync of a large list takes far longer than the 2 minutes the poll used to stop at.
     */
    pollDelay(n) {
        return n < 20 ? 3000 : Math.min(15000, Math.round(3000 * Math.pow(1.1, n - 19)));
    },

    /**
     * #63: whether poll `n` (from 0) goes on, given the source's { all, epg } sync rows: while the server says a sync
     * runs, always; once the 'all' row is there and nothing runs, no; with no row yet (the sync has not started), for
     * one minute (20 polls) and then no.
     */
    keepPolling(rows, n) {
        const mine = rows || {};
        if ([mine.all, mine.epg].some(r => r && r.status === 'syncing')) return true;
        if (mine.all) return false;
        return n < 19;
    },

    roleLabel(provider, backupIndex) {
        if (provider.takingOver === 'waiting') return 'Taking over';
        return provider.role === 'backup' ? `Backup ${backupIndex}` : 'Primary';
    },

    /** The one taking over first, then the primary, then backups by priority (empty last) then id. */
    order(list) {
        const rank = p => (p.takingOver === 'waiting' ? -1 : p.role === 'backup' ? 1 : 0);
        return [...list].sort((a, b) => rank(a) - rank(b)
            || (a.role === 'backup' ? (a.priority ?? 999) - (b.priority ?? 999) : 0) || a.id - b.id);
    },

    /** The ids in card order after moving one card up (-1) or down (+1); null when it cannot move. */
    moved(list, id, direction) {
        const ids = ProviderFormat.order(list).map(p => p.id);
        const from = ids.indexOf(id);
        const to = from + direction;
        if (from < 0 || to < 0 || to >= ids.length) return null;
        [ids[from], ids[to]] = [ids[to], ids[from]];
        return ids;
    },

    /**
     * The request body for a card's form: everything for a new provider, only what changed for
     * an existing one (`saved` = GET /api/sources/:id). An empty password keeps the saved one.
     * Returns { body } or { error } (a plain sentence).
     */
    buildSave(saved, values) {
        const v = (k) => String(values[k] ?? '').trim();
        const type = saved ? saved.type : v('type');
        if (!v('name')) return { error: 'Give the provider a name.' };
        if (!v('url')) return { error: type === 'xtream' ? 'Enter the server address.' : 'Enter the M3U address.' };
        if (!saved) {
            if (type === 'xtream' && (!v('username') || !v('password'))) return { error: 'Enter the username and password.' };
            const body = { type, name: v('name'), url: v('url') };
            if (type === 'xtream') { body.username = v('username'); body.password = v('password'); }
            if (v('epgUrl')) body.epgUrl = v('epgUrl');
            if (type === 'xtream' && v('idOverlayUrl')) body.idOverlayUrl = v('idOverlayUrl'); // an M3U is its own id list
            return { body };
        }
        const body = {};
        for (const k of ['name', 'url']) if (v(k) !== String(saved[k] ?? '')) body[k] = v(k);
        if (type === 'xtream') {
            if (v('username') !== String(saved.username ?? '')) body.username = v('username');
            if (v('password')) body.password = v('password');
        }
        for (const k of ['epgUrl', 'idOverlayUrl']) if (v(k) !== String(saved[k] ?? '')) body[k] = v(k);
        return { body };
    }
};

class ProvidersSettings {
    constructor() {
        this.providers = [];
        this.guides = [];            // standalone guide sources left from before 0182
        this.coverage = new Map();   // backup id -> { linked, linkable } (GET /api/links/summary)
        this.accounts = new Map();   // id -> { account, effective }
        this.syncRows = new Map();   // id -> { all, epg } sync_status rows
        this.polls = new Map();      // id -> polls left while a sync runs
        this.open = new Map();       // id (or 'new') -> the saved source the open form edits (null for new)
        this.token = 0;
        const tab = document.getElementById('tab-providers');
        tab?.addEventListener('click', (e) => {
            const button = e.target?.closest?.('button[data-provider-action]');
            if (button) this.act(button.dataset.providerAction, button.dataset.id, button);
        });
        tab?.addEventListener('change', (e) => {
            if (e.target?.matches?.('[data-field="type"]')) this.syncTypeFields(e.target.closest('.provider-card'));
            if (e.target?.closest?.('.provider-card[data-id="new"]')) this.showSaveAnyway(false);
        });
        // #330: "Save anyway" answers the details that failed their test; a changed field is tested again.
        tab?.addEventListener('input', (e) => {
            if (e.target?.closest?.('.provider-card[data-id="new"]')) this.showSaveAnyway(false);
        });
    }

    setStatus(text, isError = false) {
        const status = document.getElementById('providers-status');
        if (!status) return;
        status.textContent = text;
        status.classList.toggle('error', isError);
    }

    setSyncRows(statuses) {
        this.syncRows = new Map();
        for (const r of Array.isArray(statuses) ? statuses : []) {
            if (r.type !== 'all' && r.type !== 'epg') continue;
            const entry = this.syncRows.get(r.source_id) || {};
            entry[r.type] = r;
            this.syncRows.set(r.source_id, entry);
        }
    }

    async load() {
        const mine = ++this.token;
        const list = document.getElementById('providers-list');
        try {
            const [providers, statuses, all, summary] = await Promise.all([
                API.sources.providers(),
                API.sources.getStatus().catch(() => []),
                API.sources.getAll().catch(() => []),
                API.links.summary().catch(() => null)
            ]);
            if (mine !== this.token) return;
            this.providers = Array.isArray(providers) ? providers : [];
            this.guides = (Array.isArray(all) ? all : []).filter(s => s.type === 'epg');
            this.setSyncRows(statuses);
            this.setCoverage(summary);
            const accounts = await Promise.all(this.providers.map(p => API.sources.account(p.id).catch(() => null)));
            if (mine !== this.token) return;
            this.accounts = new Map(this.providers.map((p, i) => [p.id, accounts[i]]));
            this.render();
        } catch (err) {
            console.error('Providers failed to load:', err);
            if (mine === this.token) UI.setState(list, 'error', 'The providers could not be loaded.', { run: () => this.load() });
        }
    }

    /** 0184: how many of the primary's channels each backup can stand in for. */
    setCoverage(summary) {
        this.coverage = new Map();
        for (const p of (summary && Array.isArray(summary.providers)) ? summary.providers : []) {
            if (p.role === 'backup') this.coverage.set(p.backupSourceId, { linked: p.linked || 0, linkable: summary.linkable || 0 });
        }
    }

    guideFact(p) {
        const F = ProviderFormat;
        if (p.role === 'backup') return p.hasEpg ? 'Saved; used when this provider is first' : 'None';
        const row = (this.syncRows.get(p.id) || {}).epg;
        if (!row) return p.hasEpg || p.type === 'xtream' ? 'Not synced yet' : 'None: add a guide address';
        const sync = F.formatSync(row);
        return `<span class="provider-${sync.level}">${F.esc(sync.text)}</span>${p.hasEpg ? '' : ' · the provider\'s own'}`;
    }

    infoHtml(p) {
        const F = ProviderFormat;
        const e = F.esc;
        const detail = this.accounts.get(p.id) || {};
        const account = detail.account || null;
        const effective = detail.effective || {};
        const expiry = F.formatExpiry(effective);
        const sync = F.formatSync((this.syncRows.get(p.id) || {}).all);
        const rows = [];
        rows.push(['Account', account
            ? `${e(account.status || 'Unknown')}${account.isTrial ? ' (trial)' : ''} · checked ${e(F.ago(account.checkedAt))}`
            : 'Not read yet']);
        rows.push(['Expires', `<span class="provider-${expiry.level} pig-amount">${e(expiry.text)}</span>`]);
        rows.push(['Connections', `<span class="pig-amount">${e(F.formatConnections(account, effective))}</span>`]);
        if (account && account.error) {
            rows.push(['Check error', `<span class="provider-error">${e(F.safeText(account.error))}</span>${account.ok ? '' : ' <span class="setting-hint inline">The last good values are kept.</span>'}`]);
        }
        if (p.type === 'm3u' && p.hasLogin !== undefined) {
            rows.push(['Login', p.hasLogin ? 'Found in the M3U'
                : '<span class="provider-soon">Not found in the M3U: no account details, and only its own channels</span>']);
        }
        rows.push(['Channels', `<span class="provider-${sync.level}">${e(sync.text)}</span>${sync.held
            ? ` <button type="button" class="btn btn-sm btn-secondary provider-inline" data-provider-action="accept-smaller" data-id="${p.id}">Accept the smaller list…</button>` : ''}`]);
        rows.push(['Guide', this.guideFact(p)]);
        if (p.role === 'backup') {
            rows.push(['Backup channels', `<span class="pig-amount">${e(Number(p.backupChannels || 0).toLocaleString())}</span>`]);
            const cover = this.coverage.get(p.id);
            rows.push(['Covers', `${cover ? `<span class="pig-amount">${e(cover.linked.toLocaleString())}</span> of <span class="pig-amount">${e(cover.linkable.toLocaleString())}</span> primary channels` : 'Not linked yet'}
                <button type="button" class="btn btn-sm btn-secondary provider-inline" data-provider-action="links" data-id="${p.id}">Review links</button>`]);
        }
        return `<dl class="provider-facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
    }

    /** 0181: a provider with the same server and login as another counts as one connection with it. */
    sharedAccountHtml(p) {
        const ids = Array.isArray(p.sharesAccountWith) ? p.sharesAccountWith : [];
        if (!ids.length) return '';
        const names = ids.map(id => (this.providers.find(o => o.id === id) || {}).name).filter(Boolean);
        if (!names.length) return '';
        return `<p class="provider-warning provider-error" role="alert">Same server and login as ${ProviderFormat.esc(names.join(', '))}: these count as one connection. Check this provider's settings.</p>`;
    }

    /** The one form every card has. `saved` is GET /api/sources/:id, or null for a new provider. */
    formHtml(id, saved) {
        const e = ProviderFormat.esc;
        const s = saved || {};
        const type = s.type || 'xtream';
        const xtream = type === 'xtream';
        return `
            <div class="provider-form" data-type="${e(type)}">
                <div class="provider-field">
                    <label>Name</label>
                    <input type="text" class="form-input" data-field="name" value="${e(s.name)}" placeholder="My provider">
                </div>
                <div class="provider-field">
                    <label>Connects with</label>
                    <select class="form-input" data-field="type"${saved ? ' disabled' : ''}>
                        <option value="xtream"${xtream ? ' selected' : ''}>Xtream login</option>
                        <option value="m3u"${xtream ? '' : ' selected'}>M3U address</option>
                    </select>
                </div>
                <div class="provider-field wide">
                    <label data-label="url">${xtream ? 'Server address' : 'M3U address'}</label>
                    <input type="text" class="form-input" data-field="url" value="${e(s.url)}" autocomplete="off"
                           placeholder="${xtream ? 'http://server.com:port' : 'https://example.com/playlist.m3u'}">
                </div>
                <div class="provider-field provider-login${xtream ? '' : ' hidden'}">
                    <label>Username</label>
                    <input type="text" class="form-input" data-field="username" value="${e(s.username)}" autocomplete="off">
                </div>
                <div class="provider-field provider-login${xtream ? '' : ' hidden'}">
                    <label>Password</label>
                    <input type="password" class="form-input" data-field="password" autocomplete="new-password"
                           placeholder="${s.hasPassword ? 'Leave empty to keep the saved password' : ''}">
                </div>
                <div class="provider-field wide">
                    <label>Guide address</label>
                    <input type="text" class="form-input" data-field="epgUrl" value="${e(s.epgUrl)}" autocomplete="off"
                           placeholder="https://example.com/guide.xml">
                    <span class="setting-hint">This provider's guide, shown while it is first. Empty: an Xtream login uses the provider's own guide.</span>
                </div>
                <div class="provider-field wide provider-login${xtream ? '' : ' hidden'}">
                    <label>EPGenius M3U (optional)</label>
                    <input type="text" class="form-input" data-field="idOverlayUrl" value="${e(s.idOverlayUrl)}" autocomplete="off"
                           placeholder="https://example.com/epgenius.m3u">
                    <span class="setting-hint">This provider's EPGenius M3U. Its guide ids are laid over the provider's own channel list, which makes matching to the first provider reliable while this one is a backup.</span>
                </div>
            </div>
            <div class="provider-save">
                <button type="button" class="btn ${saved ? 'btn-secondary' : 'btn-primary'} btn-sm" data-provider-action="save" data-id="${id}"${!saved && this.creating ? ' disabled' : ''}>${saved ? 'Save provider' : 'Add provider'}</button>
                ${saved ? '' : `<button type="button" class="btn btn-secondary btn-sm hidden" data-provider-action="save-anyway" data-id="new" id="provider-save-anyway">Save anyway</button>`}
                <button type="button" class="btn btn-secondary btn-sm" data-provider-action="cancel" data-id="${id}">Cancel</button>
                ${saved ? `<button type="button" class="btn btn-secondary btn-sm" data-provider-action="test" data-id="${id}">Test connection</button>
                <button type="button" class="btn btn-secondary btn-sm" data-provider-action="toggle" data-id="${id}">${saved.enabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn btn-danger btn-sm" data-provider-action="delete" data-id="${id}">Delete</button>` : ''}
                <span class="lineup-status" id="provider-status-${id}">${!saved && this.creating ? e(this.creating) : ''}</span>
            </div>`;
    }

    cardHtml(p, index, count) {
        const F = ProviderFormat;
        const e = F.esc;
        const isBackup = p.role === 'backup';
        const editing = this.open.has(p.id);
        return `
        <div class="provider-card${p.enabled ? '' : ' disabled'}" data-id="${p.id}">
            <div class="provider-head">
                <div class="provider-title">
                    <span class="provider-place">${index + 1}</span>
                    <strong>${e(p.name)}</strong>
                    <span class="provider-badge ${isBackup ? 'backup' : 'primary'}">${e(F.roleLabel(p, index))}</span>
                    <span class="provider-badge">${e(F.typeLabel(p.type))}</span>
                    ${p.enabled ? '' : '<span class="provider-badge off">Disabled</span>'}
                </div>
                <div class="provider-actions">
                    <button type="button" class="btn btn-sm btn-secondary" data-provider-action="up" data-id="${p.id}" title="Move up" aria-label="Move ${e(p.name)} up"${index === 0 ? ' disabled' : ''}>&uarr;</button>
                    <button type="button" class="btn btn-sm btn-secondary" data-provider-action="down" data-id="${p.id}" title="Move down" aria-label="Move ${e(p.name)} down"${index === count - 1 ? ' disabled' : ''}>&darr;</button>
                    <button type="button" class="btn btn-sm btn-secondary" data-provider-action="check" data-id="${p.id}">Check account</button>
                    <button type="button" class="btn btn-sm btn-secondary" data-provider-action="sync" data-id="${p.id}">Sync now</button>
                    <button type="button" class="btn btn-sm btn-secondary" data-provider-action="edit" data-id="${p.id}"${editing ? ' disabled' : ''}>Edit</button>
                </div>
            </div>
            ${this.sharedAccountHtml(p)}
            ${p.takingOver ? `<p class="setting-hint">${e(ProvidersSettings.takingOverText(p.name, this.primary()?.name, p.takingOver))}</p>` : ''}
            <div class="provider-body">
                <div class="provider-info" id="provider-info-${p.id}">${this.infoHtml(p)}</div>
                ${editing ? this.formHtml(p.id, this.open.get(p.id)) : `<span class="lineup-status" id="provider-status-${p.id}"></span>`}
            </div>
        </div>`;
    }

    newCardHtml(index) {
        return `
        <div class="provider-card" data-id="new">
            <div class="provider-head">
                <div class="provider-title">
                    <span class="provider-place">${index + 1}</span>
                    <strong>New provider</strong>
                    <span class="provider-badge ${index ? 'backup' : 'primary'}">${index ? `Backup ${index}` : 'Primary'}</span>
                </div>
            </div>
            <div class="provider-body">${this.formHtml('new', null)}</div>
        </div>`;
    }

    guidesHtml() {
        if (!this.guides.length) return '';
        const e = ProviderFormat.esc;
        return `
        <div class="provider-card provider-legacy">
            <div class="provider-head"><div class="provider-title"><strong>Other guides</strong></div></div>
            <p class="setting-hint">Added before a guide address lived on each provider's card. They still sync and are merged into the guide.
                To keep one, copy it to a provider's guide address; then delete it here.</p>
            ${this.guides.map(g => `
            <div class="provider-head">
                <div class="provider-title">${e(g.name)}${g.enabled ? '' : ' <span class="provider-badge off">Disabled</span>'}</div>
                <div class="provider-actions">
                    <button type="button" class="btn btn-sm btn-secondary" data-provider-action="sync-guide" data-id="${g.id}">Sync now</button>
                    <button type="button" class="btn btn-sm btn-danger" data-provider-action="delete-guide" data-id="${g.id}">Delete</button>
                </div>
            </div>`).join('')}
        </div>`;
    }

    /** Draw every card. What is typed in an open form stays (#661), except in the card `closed`. */
    render({ closed = null } = {}) {
        const list = document.getElementById('providers-list');
        if (!list) return;
        const forms = () => [...list.querySelectorAll('.provider-card')].filter(card => card.querySelector('.provider-form'));
        const typed = new Map(forms().filter(card => card.dataset.id !== closed).map(card => [card.dataset.id, this.readForm(card)]));
        const ordered = ProviderFormat.order(this.providers);
        // With nothing set up yet there is one card, waiting to be filled in.
        const adding = this.open.has('new') || ordered.length === 0;
        list.innerHTML = ordered.map((p, i) => this.cardHtml(p, i, ordered.length)).join('')
            + (adding ? this.newCardHtml(ordered.length) : '')
            + (adding ? '' : `<button type="button" class="btn btn-secondary provider-add" data-provider-action="add" data-id="new">Add a ${ordered.length ? 'backup ' : ''}provider</button>`)
            + this.guidesHtml();
        for (const card of forms()) {
            for (const [field, value] of Object.entries(typed.get(card.dataset.id) || {})) card.querySelector(`[data-field="${field}"]`).value = value;
            if (card.dataset.id === 'new') this.syncTypeFields(card);
        }
    }

    /** The login boxes and the address label follow "Connects with" (a new card only). */
    syncTypeFields(card) {
        const xtream = card?.querySelector('[data-field="type"]')?.value !== 'm3u';
        card?.querySelectorAll('.provider-login').forEach(el => el.classList.toggle('hidden', !xtream));
        const label = card?.querySelector('[data-label="url"]');
        if (label) label.textContent = xtream ? 'Server address' : 'M3U address';
        const url = card?.querySelector('[data-field="url"]');
        if (url) url.placeholder = xtream ? 'http://server.com:port' : 'https://example.com/playlist.m3u';
    }

    cardStatus(id, text, isError = false) {
        const el = document.getElementById(`provider-status-${id}`);
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('error', isError);
    }

    readForm(card) {
        const out = {};
        for (const f of ['name', 'type', 'url', 'username', 'password', 'epgUrl', 'idOverlayUrl']) {
            out[f] = card.querySelector(`[data-field="${f}"]`)?.value ?? '';
        }
        return out;
    }

    async act(action, rawId, button) {
        if (action === 'add') { this.open.set('new', null); return this.render(); }
        if (action === 'cancel') { this.open.delete(rawId === 'new' ? 'new' : Number(rawId)); return this.render({ closed: String(rawId) }); }
        if (action === 'save' && rawId === 'new') return this.create(button);
        if (action === 'save-anyway') return this.create(button, { tested: true });
        const id = Number(rawId);
        if (action === 'sync-guide' || action === 'delete-guide') return this.guideAct(action, id, button);
        const p = this.providers.find(x => x.id === id);
        if (!p) return;
        if (action === 'edit') return this.edit(p, button);
        if (action === 'save') return this.save(p, button);
        if (action === 'up' || action === 'down') return this.move(p, action === 'up' ? -1 : 1);
        if (action === 'check') return this.check(p, button);
        if (action === 'sync') return this.sync(p, button);
        if (action === 'accept-smaller') return this.acceptSmaller(p, button);
        if (action === 'test') return this.test(p, button);
        if (action === 'toggle') return this.toggle(p, button);
        if (action === 'delete') return this.remove(p, button);
        if (action === 'links') return window.app?.pages?.settings?.showBackupLinks?.(p.id);
    }

    /** The lists that show channels follow a change of provider. */
    async refreshChannels() {
        window.app?.pages?.settings?.backupLinks?.invalidate?.();
        try {
            await window.app?.channelList?.loadSources?.();
            await window.app?.channelList?.loadChannels?.();
        } catch { /* the lists reload on their own next time */ }
    }

    async edit(p, button) {
        button.disabled = true;
        try {
            this.open.set(p.id, await API.sources.getById(p.id));
            this.render();
        } catch (err) {
            button.disabled = false;
            this.cardStatus(p.id, UI.errorText(err, 'The provider could not be loaded.'), true);
        }
    }

    /** A very large M3U is worth a warning before it is synced. */
    async largePlaylistOk(url) {
        try {
            const estimate = await API.sources.estimateByUrl(url, 'm3u');
            if (!estimate.needsWarning) return true;
            return confirm(`This M3U has ${Number(estimate.count).toLocaleString()} channels. Syncing may take several minutes. Add the provider anyway?`);
        } catch { return true; }
    }

    showSaveAnyway(show) {
        document.getElementById('provider-save-anyway')?.classList.toggle('hidden', !show);
    }

    /**
     * #330: the details are tested before anything is saved. A pass saves (and syncs); a failure says why and offers
     * "Save anyway", which saves without testing again (`tested`).
     */
    async create(button, { tested = false } = {}) {
        const card = button.closest('.provider-card');
        if (this.creating) return;
        const built = ProviderFormat.buildSave(null, this.readForm(card));
        if (built.error) { this.cardStatus('new', built.error, true); return; }
        // Another card's button draws the form again meanwhile: the new one is told too (#661), so it is added once.
        const step = (text) => { this.creating = text; this.cardStatus('new', text); };
        const stop = () => {
            this.creating = null;
            for (const b of [button, document.querySelector?.('[data-provider-action="save"][data-id="new"]')]) if (b) b.disabled = false;
        };
        button.disabled = true;
        this.showSaveAnyway(false);
        if (!tested) {
            step('Testing the connection…');
            const { type, url, username, password } = built.body;
            let failure = null;
            try {
                const result = await API.sources.testDetails({ type, url, username, password });
                if (!result.success) failure = ProviderFormat.safeText(result.error || result.message || 'no reply');
            } catch (err) {
                failure = UI.errorText(err, 'the connection test could not be run');
            }
            if (failure) {
                stop();
                this.cardStatus('new', `Connection failed: ${String(failure).replace(/[.\s]+$/, '')}. Check the details, or save anyway.`, true);
                this.showSaveAnyway(true);
                return;
            }
        }
        step('Adding…');
        try {
            if (built.body.type === 'm3u' && !(await this.largePlaylistOk(built.body.url))) {
                stop();
                this.cardStatus('new', '');
                return;
            }
            const created = await API.sources.create(built.body);
            this.creating = null;
            this.open.delete('new');
            await this.load();
            if (created?.id) { this.cardStatus(created.id, 'Added. Syncing…'); this.pollSync(created.id); }
            this.refreshChannels();
        } catch (err) {
            stop();
            this.cardStatus('new', UI.errorText(err, 'The provider was not added.'), true);
        }
    }

    async save(p, button) {
        const card = button.closest('.provider-card');
        const built = ProviderFormat.buildSave(this.open.get(p.id), this.readForm(card));
        if (built.error) { this.cardStatus(p.id, built.error, true); return; }
        if (Object.keys(built.body).length === 0) { this.open.delete(p.id); this.render(); return; }
        button.disabled = true;
        this.cardStatus(p.id, 'Saving…');
        try {
            await API.sources.update(p.id, built.body);
            this.open.delete(p.id);
            await this.load();
            // Any change here starts a sync of the provider.
            this.cardStatus(p.id, 'Saved. Syncing…');
            this.pollSync(p.id);
        } catch (err) {
            button.disabled = false;
            this.cardStatus(p.id, UI.errorText(err, 'The provider was not saved.'), true);
        }
    }

    /** The provider whose channels are shown now (the first card, unless that one is still taking over). */
    primary() { return this.providers.find(x => x.role !== 'backup'); }

    async move(p, direction) {
        const ids = ProviderFormat.moved(this.providers, p.id, direction);
        if (!ids) return;
        const first = ProviderFormat.order(this.providers)[0];
        const primary = this.primary() || first;
        if (ids[0] !== first.id && ids[0] !== primary.id) {
            const next = this.providers.find(x => x.id === ids[0]);
            // #15 (0375): say what of the lineup carries over (the server's dry run) before anything changes.
            let report = null;
            try { report = await API.sources.promotionPreview(next.id); } catch (e) { /* the general wording */ }
            if (!confirm(ProvidersSettings.promotionText(next.name, primary.name, report))) return;
        }
        this.setStatus('Saving the order…');
        try {
            const result = await API.sources.setOrder(ids);
            await this.load();
            this.setStatus(result?.primaryChanged ? `Order saved. ${this.providers.find(x => x.id === ids[0])?.name || 'The first provider'} takes over once its channels are in…` : 'Order saved');
            if (result?.primaryChanged) for (const id of ids.slice(0, 2)) this.pollSync(id);
            this.refreshChannels();
        } catch (err) {
            this.setStatus(UI.errorText(err, 'The order was not saved.'), true);
            await this.load();
        }
    }

    async check(p, button) {
        button.disabled = true;
        this.cardStatus(p.id, 'Checking…');
        try {
            this.accounts.set(p.id, await API.sources.checkAccount(p.id));
            const info = document.getElementById(`provider-info-${p.id}`);
            if (info) info.innerHTML = this.infoHtml(p);
            this.cardStatus(p.id, '');
        } catch (err) {
            this.cardStatus(p.id, UI.errorText(err, 'The account could not be checked.'), true);
        }
        button.disabled = false;
    }

    async sync(p, button) {
        button.disabled = true;
        this.cardStatus(p.id, 'Starting the sync…');
        try {
            await API.sources.sync(p.id);
            this.cardStatus(p.id, 'Sync started');
            this.pollSync(p.id);
        } catch (err) {
            this.cardStatus(p.id, UI.errorText(err, 'The sync could not be started.'), true);
        }
        button.disabled = false;
    }

    /** #42: apply the smaller list the provider is sending now, after a confirm that says what it removes. */
    async acceptSmaller(p, button) {
        if (!window.confirm(`Sync ${p.name} and keep the smaller list it sends now? Channels missing from it are removed from the guide and every device until the provider sends them again.`)) return;
        button.disabled = true;
        this.cardStatus(p.id, 'Starting the sync…');
        try {
            await API.sources.sync(p.id, { acceptSmaller: true });
            this.cardStatus(p.id, 'Sync started');
            this.pollSync(p.id);
        } catch (err) {
            this.cardStatus(p.id, UI.errorText(err, 'The sync could not be started.'), true);
        }
        button.disabled = false;
    }

    async test(p, button) {
        button.disabled = true;
        this.cardStatus(p.id, 'Testing the saved connection…');
        try {
            const result = await API.sources.test(p.id);
            if (result.success) this.cardStatus(p.id, 'Connection successful');
            else this.cardStatus(p.id, `Connection failed: ${ProviderFormat.safeText(result.error || result.message || 'no reply')}`, true);
        } catch (err) {
            this.cardStatus(p.id, UI.errorText(err, 'The connection test could not be run.'), true);
        }
        button.disabled = false;
    }

    async toggle(p, button) {
        button.disabled = true;
        // Disabling the main provider empties the lists: say so, and what is still going to record, before anything changes.
        if (p.enabled && p.role !== 'backup') {
            let bookings = null;
            try { bookings = (await API.sources.disablePreview(p.id)).bookings; } catch (e) { /* the general wording */ }
            if (!confirm(ProvidersSettings.disableText(p.name, bookings))) { button.disabled = false; return; }
        }
        try {
            await API.sources.toggle(p.id);
            this.open.delete(p.id);
            await this.load();
            this.refreshChannels();
        } catch (err) {
            button.disabled = false;
            this.cardStatus(p.id, UI.errorText(err, 'The provider could not be changed.'), true);
        }
    }

    async remove(p, button) {
        button.disabled = true;
        const stop = (text) => { button.disabled = false; this.cardStatus(p.id, text, true); };
        let report;
        try { report = await API.sources.deletePreview(p.id); } catch (err) { return stop(UI.errorText(err, `${p.name} was not deleted: what is on it could not be checked.`)); }
        if (report.recording.length) return stop(ProvidersSettings.recordingText(p.name, report));
        if (!confirm(ProvidersSettings.removalText(p, this.primary()?.name, report))) { button.disabled = false; return; }
        try {
            await API.sources.delete(p.id, report.clear ? '' : report.token);
        } catch (err) {
            if (err?.code === 'still_on_it') return this.remove(p, button); // more is on it than was asked about: ask again
            return stop(UI.errorText(err, 'The provider was not deleted.'));
        }
        this.open.delete(p.id);
        await this.load();
        this.refreshChannels();
    }

    async guideAct(action, id, button) {
        const g = this.guides.find(x => x.id === id);
        if (!g) return;
        button.disabled = true;
        try {
            if (action === 'sync-guide') {
                await API.sources.sync(id);
                this.setStatus(`Syncing ${g.name}…`);
            } else if (confirm(`Delete the guide ${g.name}? Its programmes are removed from the guide and cannot be brought back.`)) {
                await API.sources.delete(id);
                await this.load();
                return;
            }
        } catch (err) {
            this.setStatus(UI.errorText(err, 'That could not be done.'), true);
        }
        button.disabled = false;
    }

    /**
     * Refresh one card's facts until its sync has finished. #63: as long as the server says it runs (it used to stop
     * after 40 polls, 2 minutes), every 3 s at first and then gently less often (ProviderFormat.pollDelay). Asked again
     * while it polls, it starts its count again rather than a second loop.
     */
    pollSync(id) {
        const running = this.polls.has(id);
        this.polls.set(id, 0);
        if (!running) this.nextPoll(id);
    }

    nextPoll(id) {
        setTimeout(async () => {
            const n = this.polls.get(id);
            if (n === undefined) return;
            this.polls.set(id, n + 1);
            try {
                const rows = await API.sources.getStatus();
                this.setSyncRows(rows);
                const mine = this.syncRows.get(id) || {};
                const [detail, list] = [await API.sources.account(id).catch(() => null), await API.sources.providers().catch(() => null)];
                if (detail) this.accounts.set(id, detail);
                // The new primary has taken over, or not after all.
                const roles = (rows) => (rows || []).map(x => `${x.id}:${x.role}:${x.takingOver || ''}`).sort().join();
                if (list && roles(list) !== roles(this.providers) && !this.open.size) await this.load();
                const p = this.providers.find(x => x.id === id);
                if (list) { const fresh = list.find(x => x.id === id); if (fresh && p) p.backupChannels = fresh.backupChannels; }
                const info = document.getElementById(`provider-info-${id}`);
                if (info && p) info.innerHTML = this.infoHtml(p);
                if (!ProviderFormat.keepPolling(mine, n)) {
                    this.polls.delete(id);
                    if (mine.all) { this.cardStatus(id, ''); this.refreshChannels(); } // the new channels reach the player
                    return;
                }
            } catch { /* the server did not answer: try again, a little later each time */ }
            this.nextPoll(id);
        }, ProviderFormat.pollDelay(this.polls.get(id) || 0));
    }
}

window.ProviderFormat = ProviderFormat;
/** The question before the main provider is disabled. `bookings`: recordings still to come on it, null when not known. */
ProvidersSettings.disableText = (name, bookings) => {
    const booked = bookings === null ? 'Recordings already booked on its channels will still record'
        : bookings === 0 ? 'No recordings are booked on its channels'
            : bookings === 1 ? '1 recording is booked on its channels and will still record'
                : `${Number(bookings).toLocaleString()} recordings are booked on its channels and will still record`;
    return `Disable ${name}?\n\nIts channels disappear from the Guide, channel lists, search and Sport on every device until you enable it again. `
        + 'Favourites, channel numbers and hidden channels are kept.'
        + `\n\n${booked}. Recording rules book nothing new on it while it is disabled.`;
};
/**
 * #15 (0375): the question asked before a backup becomes the primary, from GET /api/sources/:id/promotion-preview.
 * Without a report (an older server, a failed read) it says what happens in general.
 */
ProvidersSettings.promotionText = (next, first, r) => {
    const n = (v) => Number(v || 0).toLocaleString();
    const head = `Make ${next} the primary provider?\n\nIts channels and guide replace ${first}'s, and ${first} becomes a backup; `
        + `${first}'s own choices are kept for if you move it back. ${first} stays the primary until ${next}'s channels are in, which can take a few minutes.`;
    if (!r || !r.shown) return `${head}\n\nFavourites, channel numbers and scheduled recordings belong to the current primary's channels.`;
    const lines = [head, ''];
    if (r.visibility === 'own') {
        lines.push(`${next} shows the channels you chose when it was the primary before.${r.seriesRules?.total ? ' A series rule on a channel you hid there waits until you show it.' : ''}`);
    } else if (!r.shown.carried) {
        lines.push(`No channel on ${next} is matched yet, so all of its channels are shown and none of ${first}'s choices move to it.`);
    } else {
        lines.push(`Of ${first}'s ${n(r.shown.total)} shown channels, ${n(r.shown.carried)} have a match on ${next} and stay shown; `
            + `every other ${next} channel starts hidden.`);
    }
    if (r.missing && r.missing.count) {
        lines.push(`${n(r.missing.count)} have no usable match${r.missing.withPendingMatch ? ` (${n(r.missing.withPendingMatch)} have one waiting for approval under Backup links)` : ''}`
            + `${r.missing.names && r.missing.names.length ? `, for example: ${r.missing.names.slice(0, 8).join(', ')}` : ''}.`);
    }
    const carried = ProvidersSettings.carriedText(r);
    if (carried) lines.push(carried);
    const waiting = [['favourite', r.waiting?.favourites], ['series rule', r.waiting?.seriesRules], ['scheduled recording', r.waiting?.schedules]]
        .filter(([, count]) => count).map(([what, count]) => `${n(count)} ${what}${count === 1 ? '' : 's'}`);
    if (waiting.length) lines.push(`Still waiting on an earlier provider to move to ${first}, and not matched on ${next}: ${waiting.join(', ')}. They stay where they are.`);
    if (r.listingUnknown) lines.push(`${next} has not synced since this update, so a few of these may turn out not to be in its channel list.`);
    return lines.join('\n');
};

/** The report's "Carried over: 6 of 7 favourites, ..." line, or '' when there is nothing to carry. */
ProvidersSettings.carriedText = (r) => {
    const n = (v) => Number(v || 0).toLocaleString();
    const part = (label, x) => (x && x.total ? `${n(x.carried)} of ${n(x.total)} ${label}` : null);
    const carried = [part('channel numbers', r.numbers), part('favourites', r.favourites), part('guide matches', r.guideMatches),
        part('series rules', r.seriesRules), part('scheduled recordings', r.schedules)].filter(Boolean);
    if (!carried.length) return '';
    return `Carried over: ${carried.join(', ')}.${r.guideMatches?.total ? ' A guide match counts only where the new guide has its programmes.' : ''}`;
};

/** Some of the names, each once, and how many more: "Darts, News HD and 3 more". The server sends 20 at most. */
ProvidersSettings.someOf = (names) => {
    const shown = names.slice(0, 5), more = names.length - shown.length;
    if (more > 0) return `${shown.join(', ')} and ${names.length >= 20 ? 'others' : `${more} more`}`;
    return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0];
};

/** It records now, so it can't be deleted yet. */
ProvidersSettings.recordingText = (name, r) => `${name} is recording ${ProvidersSettings.someOf(r.recording)}. `
    + 'Stop the recording, or wait until it ends, then delete it.';

/** The question before a provider is deleted, from what is only on it (GET /api/sources/:id/delete-preview). */
ProvidersSettings.removalText = (p, primary, r) => {
    const lines = [`Delete ${p.name}? This can't be undone.`];
    const line = (one, many, x) => (x.count ? `• ${x.count.toLocaleString()} ${x.count === 1 ? one : many}: ${ProvidersSettings.someOf(x.names)}` : null);
    const lost = [line('favourite', 'favourites', r.favourites), line('series rule', 'series rules', r.seriesRules), line('scheduled recording', 'scheduled recordings', r.bookings),
        line(`channel ${primary} has not listed yet, with its number`, `channels ${primary} has not listed yet, with their numbers`, r.channels)].filter(Boolean);
    if (r.next) {
        lines.push(`It is the primary provider: its channels, their numbers and its guide go. ${r.next.name} becomes the primary, but nothing moves to it.`);
        if (lost.length) lines.push(`Deleted with it:\n${lost.join('\n')}`);
        if (r.takingOver === r.next.id) lines.push(`To keep what has a match on ${r.next.name}, cancel, and wait: it is taking over, and becomes the primary once its channels are in.`);
        else lines.push(`To keep what has a match on ${r.next.name}, cancel, move ${r.next.name} to the top, and delete ${p.name} once ${r.next.name} is the primary.`);
        return lines.join('\n\n');
    }
    if (r.role === 'primary') lines.push('It is your only provider: its channels, their numbers and its guide go.');
    if (lost.length) lines.push(`${r.role === 'primary' ? 'Deleted with it' : `Only on ${p.name}, and deleted with it`}:\n${lost.join('\n')}`);
    if (r.unsure) lines.push(`Some of these favourites may be on ${primary} too, under another name: the channels of the two are not matched now.`);
    if (r.takingOver === p.id) lines.push(`${p.name} is taking over as the primary. Deleted, it does not, and ${primary} stays the primary.`);
    if (r.guide) lines.push(`The guide on screen is still ${p.name}'s, as there is none from ${primary} yet. The guide will be empty until there is.`);
    if (r.role === 'backup') {
        if (r.clear) lines.push(`Nothing is on ${p.name} alone. What you have on ${primary} stays as it is.`);
        else if (r.bookings.count) lines.push(`To keep the scheduled recordings, cancel, and delete ${p.name} once they have been made.`);
        lines.push(`${primary}'s channels lose ${p.name} as a backup, and ${p.name}'s own channel numbers, guide matches and hidden channels are forgotten.`);
    }
    return lines.join('\n\n');
};

/** The provider that is to be the primary, while its channels are not in (GET /api/sources/providers `takingOver`). */
ProvidersSettings.takingOverText = (name, primary, state) => state === 'failed'
    ? `${name} did not become the primary: for 30 days its channel list could not be read, or had none of the channels matched for it. ${primary || 'The primary'} stays as it is. Move ${name} to the top to try again.`
    : `Becomes the primary once its channels are in. Until then ${primary || 'the present one'} stays the primary.`;

window.ProvidersSettings = ProvidersSettings;
