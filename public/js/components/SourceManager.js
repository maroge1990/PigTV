/**
 * Source Manager Component
 * The Manage Content browser: which categories and channels of a provider are shown.
 * (Adding and editing providers moved to Settings -> Providers in 0182.)
 */

class SourceManager {
    constructor() {
        // Content browser state (live channels only since 0121: movies and series are gone)
        this.treeData = null; // { type: 'channels', sourceId, groups: [{ id, name, categoryId, items: [] }] }
        this.hiddenSet = new Set(); // Set of hidden item keys (current state)
        this.originalHiddenSet = new Set(); // Set of hidden item keys (state when loaded)
        this.expandedGroups = new Set(); // Set of expanded group IDs
        this.searchQuery = ''; // Search filter for content browser
        this.undoSnapshot = null; // #16: { sourceId, hidden } before the last save, for one-step Undo (#174: per provider)
        this.saving = false; // #175: one save at a time
        this.recheck = null; // #661: { sourceId, hidden } when a save did not end well (readSavedAgain); `hidden`: the state before it
        this.unplaced = null; // ticks waiting for a list that could not be read

        this.init();
    }

    /** #128: unsaved ticks that a reload, another source or leaving the page would lose. */
    isDirty() {
        if (!this.treeData) return false;
        if (this.hiddenSet.size !== this.originalHiddenSet.size) return true;
        for (const key of this.hiddenSet) if (!this.originalHiddenSet.has(key)) return true;
        return false;
    }

    /**
     * Whether each group and channel of the list read is hidden in `set`, by its key in the sets (and `alias`, channelIds).
     * What a list read later has besides these is not in the answer: lay() leaves it as it is.
     */
    stateIn(set) {
        const state = new Map();
        for (const g of this.treeData.groups) {
            if (g.categoryId) state.set(`${this.groupItemType()}:${g.categoryId}`, set.has(`${this.groupItemType()}:${g.categoryId}`));
            for (const i of g.items) {
                const hidden = set.has(`${i.type}:${i.id}`), { keys, any } = this.stateKeys(i);
                for (const key of keys) state.set(key, hidden);
                if (any) state.set(any, state.has(any) && state.get(any) !== hidden ? null : hidden);
            }
        }
        return state;
    }

    /**
     * A channel's keys in such a state. One of several copies has its own only while there are as many, since which one went
     * is not known; `any` is for all of that name at its address, null in the state when they differ.
     */
    stateKeys(i) {
        const copies = i.seen?.copies > 1 ? `\n(${i.seen.copies})` : '';
        return { keys: [i.id, i.alias].filter(Boolean).map(id => `${i.type}:${id}${copies}`),
            any: i.alias ? `${i.type}:${i.alias.replace(/\n\d+$/, '\n*')}` : null };
    }

    /** Every tick as it is on the screen, changed or not. */
    allTicks() {
        return this.stateIn(this.hiddenSet);
    }

    /** The unsaved ones only. */
    unsavedTicks() {
        const saved = this.stateIn(this.originalHiddenSet);
        return new Map([...this.allTicks()].filter(([key, hidden]) => saved.get(key) !== hidden));
    }

    /** `base` with `state` (stateIn) laid over it, for what is in the list read now. */
    lay(base, state) {
        const set = new Set(base);
        const put = (key, hidden) => { if (hidden === true) set.add(key); else if (hidden === false) set.delete(key); };
        for (const g of this.treeData.groups) {
            if (g.categoryId) put(`${this.groupItemType()}:${g.categoryId}`, state.get(`${this.groupItemType()}:${g.categoryId}`));
            for (const i of g.items) {
                const { keys: [own, alias], any } = this.stateKeys(i);
                put(`${i.type}:${i.id}`, state.get(own) ?? state.get(alias) ?? state.get(any));
            }
        }
        return set;
    }

    /**
     * What each channel read is known by here. Lines of one group that share an address (headings) have keys that only their
     * order tells apart, so those go by their name, and by order only among lines of the same name.
     * That name is the `alias` of the others: a line can come to share its address, or stop, between two readings.
     */
    static channelIds(channels) {
        const shared = new Map(), lines = new Map(), seen = new Map(), ids = new Map(), aliases = new Map();
        const address = (ch) => `${ch.categoryId ?? ''}\n${ch.key.replace(/#\d+$/, '')}`;
        for (const ch of channels) {
            if (!ch.key) continue;
            const at = address(ch);
            lines.set(at, (lines.get(at) || 0) + 1);
            shared.set(at, (shared.get(at) || new Set()).add(ch.name));
        }
        for (const ch of channels) {
            if (!ch.key) { ids.set(ch, String(ch.id)); continue; }
            const at = address(ch), named = `${at}\n${ch.name}`, n = seen.get(named) || 0;
            seen.set(named, n + 1);
            aliases.set(ch, `${named}\n${n}`);
            ids.set(ch, shared.get(at).size === 1 ? `${ch.categoryId ?? ''}\n${ch.key}` : `${named}\n${n}`);
        }
        const count = (ch) => ch.key && lines.get(address(ch)) > 1 ? { lines: lines.get(address(ch)), copies: seen.get(`${address(ch)}\n${ch.name}`) } : {};
        return { idOf: (ch) => ids.get(ch), aliasOf: (ch) => aliases.get(ch), count };
    }

    /**
     * #661: the save before this one ended half way, or its answer never came, so what is saved is not known. It is read
     * again under the ticks on the screen; not during a sync, which has the flags part-way through moving. False: not read.
     */
    async readSavedAgain() {
        const sourceId = this.treeData.sourceId;
        this.saving = true;
        try {
            const read = await API.sources.catalogue(sourceId);
            if (this.treeData.sourceId !== sourceId) return false;
            if (read.syncing) {
                UI.toast('Channels are being updated from the provider. Press Save again when the sync finishes.', { kind: 'error' });
                return false;
            }
            await this.loadContentTree(sourceId, this.unplaced || this.allTicks(), read);
            return true;
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not save the changes.'), { kind: 'error' });
            return false;
        } finally {
            this.saving = false;
        }
    }

    /**
     * What the hide and show requests name an item by: a channel also by its group, key and name (#656), and how many
     * lines, and of that name, share its address in the group when it is not the only one (hiddenChannels.mts, finder).
     */
    itemRequest(sourceId, item) {
        return { sourceId, itemType: item.type, itemId: item.itemId, ...(item.key ? { categoryId: item.categoryId, key: item.key, name: item.name, ...item.seen } : {}) };
    }

    /** #16: the counts a save would apply: channels newly shown and newly hidden, and the total shown after. */
    pendingCounts() {
        const visible = (set, group, item) => !set.has(`${item.type}:${item.id}`)
            && (!group.categoryId || !set.has(`${this.groupItemType()}:${group.categoryId}`));
        let show = 0, hide = 0, before = 0, after = 0;
        for (const group of this.treeData?.groups || []) {
            for (const item of group.items) {
                const was = visible(this.originalHiddenSet, group, item), now = visible(this.hiddenSet, group, item);
                if (was) before++;
                if (now) after++;
                if (!was && now) show++;
                if (was && !now) hide++;
            }
        }
        return { show, hide, before, after };
    }

    init() {
        this.initContentBrowser();
    }

    /**
     * Initialize content browser
     */
    initContentBrowser() {
        this.contentSourceSelect = document.getElementById('content-source-select');
        this.contentTree = document.getElementById('content-tree');

        // Source selection
        this.contentSourceSelect?.addEventListener('change', () => this.reloadContentTree());

        // Show All / Hide All buttons
        document.getElementById('content-show-all')?.addEventListener('click', () => this.setAllVisibility(true));
        document.getElementById('content-hide-all')?.addEventListener('click', () => this.setAllVisibility(false));

        // Save Changes button
        document.getElementById('content-save')?.addEventListener('click', () => this.saveContentChanges());
        document.getElementById('content-undo')?.addEventListener('click', () => this.undoLastSave());

        // #128: leaving the page with unsaved ticks asks first.
        window.addEventListener?.('beforeunload', (e) => {
            if (!this.isDirty()) return;
            e.preventDefault();
            e.returnValue = '';
        });

        // Search input
        const searchInput = document.getElementById('content-search');
        const searchClear = searchInput?.parentElement?.querySelector('.search-clear');

        searchInput?.addEventListener('input', (e) => {
            this.searchQuery = e.target.value.toLowerCase().trim();
            this.renderTree();
        });

        searchClear?.addEventListener('click', () => {
            if (searchInput) {
                searchInput.value = '';
                this.searchQuery = '';
                this.renderTree();
            }
        });
    }

    /**
     * Reload content tree based on current type and source
     */
    reloadContentTree() {
        const sourceId = this.contentSourceSelect?.value;
        // #175: not while a save is running: it finishes on the provider it started on.
        if (this.saving) {
            if (this.contentSourceSelect && this.treeData) this.contentSourceSelect.value = String(this.treeData.sourceId);
            return;
        }
        // #128: another provider throws the unsaved ticks away: ask first.
        if (this.isDirty() && String(sourceId) !== String(this.treeData.sourceId)
            && !window.confirm('Discard the changes you have not saved?')) {
            if (this.contentSourceSelect) this.contentSourceSelect.value = String(this.treeData.sourceId);
            return;
        }
        if (!sourceId) {
            UI.setState(this.contentTree, 'empty', 'Choose a provider to see its groups and channels.');
            return;
        }
        this.loadContentTree(parseInt(sourceId));
    }

    /**
     * #10 (0359): "New on the provider": groups the provider added since the last sync. They arrive hidden, so the guide
     * and the TV do not fill up with thousands of channels; each can be shown here (at once), or the list cleared.
     */
    /** #176: the list box emptied, and any answer still on its way made stale. */
    clearNewGroups() {
        this.newGroupsGen = (this.newGroupsGen || 0) + 1;
        this.newGroups = [];
        const box = document.getElementById('content-new-groups');
        if (box) { box.hidden = true; box.innerHTML = ''; }
    }

    /** Whether `sourceId` is still the provider on screen (#176). */
    isCurrentSource(sourceId) {
        return String(this.treeData?.sourceId) === String(sourceId);
    }

    async loadNewGroups(sourceId) {
        const box = document.getElementById('content-new-groups');
        if (!box) return;
        const gen = (this.newGroupsGen = (this.newGroupsGen || 0) + 1);
        let groups = [];
        try { groups = await API.channels.newGroups(sourceId); } catch { groups = []; }
        // #176: an answer for a provider no longer on screen, or overtaken by a newer load, is dropped.
        if (gen !== this.newGroupsGen || !this.isCurrentSource(sourceId)) return;
        this.newGroups = Array.isArray(groups) ? groups : [];
        box.hidden = this.newGroups.length === 0;
        if (box.hidden) { box.innerHTML = ''; return; }
        const e = (v) => UI.escape(String(v ?? ''));
        box.innerHTML = `<h3>New on the provider</h3>
            <p class="setting-hint">New groups arrive hidden, so the guide and the Apple TV do not fill up with thousands of channels. Show the ones you want.</p>
            ${this.newGroups.map(g => `<div class="setting-item new-group">
                <div class="setting-info"><span class="setting-label">${e(g.name)}</span>
                    <span class="setting-hint"><span class="pig-amount">${e(Number(g.channels || 0).toLocaleString())}</span> channel${g.channels === 1 ? '' : 's'} · found <span class="pig-amount">${e(UI.date(g.foundAt))}</span></span></div>
                <button type="button" class="btn btn-sm btn-secondary" data-new-group-look="${e(g.categoryId)}">Look inside</button>
                <button type="button" class="btn btn-sm btn-secondary" data-new-group-show="${e(g.categoryId)}">Show</button>
            </div>`).join('')}
            <p><button type="button" class="btn btn-sm btn-ghost" data-new-groups-dismiss>Keep all hidden and clear this list</button></p>`;
        // #176: each action carries the provider this list came from.
        box.querySelectorAll('[data-new-group-show]').forEach(b => b.addEventListener('click', () => this.showNewGroup(b.dataset.newGroupShow, b, sourceId)));
        box.querySelectorAll('[data-new-group-look]').forEach(b => b.addEventListener('click', () => this.lookInside(b.dataset.newGroupLook, sourceId)));
        box.querySelector('[data-new-groups-dismiss]')?.addEventListener('click', () => this.dismissNewGroups(sourceId));
    }

    /** Show a new group now (the server also takes it off the list), then redraw. */
    async showNewGroup(categoryId, button, sourceId = this.treeData?.sourceId) {
        if (!this.isCurrentSource(sourceId)) return; // #176: a list left over from another provider
        if (button) button.disabled = true;
        try {
            await API.channels.show(sourceId, this.groupItemType(), categoryId);
            if (!this.isCurrentSource(sourceId)) return; // switched while it ran: the other provider's tree is untouched
            const group = this.treeData.groups.find(g => String(g.categoryId) === String(categoryId));
            for (const set of [this.hiddenSet, this.originalHiddenSet]) {
                set.delete(`${this.groupItemType()}:${categoryId}`);
                group?.items.forEach(i => set.delete(`${i.type}:${i.id}`));
            }
            this.renderTree();
            await this.loadNewGroups(sourceId);
            try { await window.app?.channelList?.loadChannels?.(); } catch { /* the list reloads on its own */ }
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not show the group.'), { kind: 'error' });
            if (button) button.disabled = false;
        }
    }

    /** Open the group in the tree below (its channels can then be ticked one by one). */
    lookInside(categoryId, sourceId = this.treeData?.sourceId) {
        if (!this.isCurrentSource(sourceId)) return;
        const group = this.treeData?.groups.find(g => String(g.categoryId) === String(categoryId));
        if (!group) return;
        this.searchQuery = '';
        const search = document.getElementById('content-search');
        if (search) search.value = '';
        this.expandedGroups.add(group.id);
        this.renderTree();
        this.contentTree?.querySelector?.(`.content-group[data-group-id="${CSS.escape(group.id)}"]`)?.scrollIntoView?.({ block: 'start' });
    }

    async dismissNewGroups(sourceId = this.treeData?.sourceId) {
        if (!this.isCurrentSource(sourceId)) return;
        try {
            await API.channels.dismissNewGroups(sourceId);
            if (this.isCurrentSource(sourceId)) await this.loadNewGroups(sourceId);
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not clear the list.'), { kind: 'error' });
        }
    }

    /**
     * Load sources into content browser dropdown
     */
    async loadContentSources() {
        try {
            // #63: the primary only, and open on it. A backup's catalogue is always empty (backups never write
            // playlist_items; their channels are under Providers › Backup links), so listing one offered an empty tree.
            const providers = await API.sources.providers();
            const select = document.getElementById('content-source-select');
            if (!select) return;
            const shown = (Array.isArray(providers) ? providers : [])
                .filter(s => (s.type === 'xtream' || s.type === 'm3u') && s.role !== 'backup')
                .sort((a, b) => (a.role === 'primary' ? 0 : 1) - (b.role === 'primary' ? 0 : 1) || a.id - b.id);
            if (!shown.length) {
                select.innerHTML = '<option value="">No provider yet</option>';
                UI.setState(this.contentTree, 'empty',
                    { title: 'No provider yet', detail: 'Add one under Settings → Providers. Its groups and channels show here once it has synced.' });
                return;
            }
            select.innerHTML = shown.map(source =>
                `<option value="${UI.escape(source.id)}">${UI.escape(source.name)} (${source.type === 'm3u' ? 'M3U' : 'Xtream'})</option>`).join('');
            // #128: coming back to this tab keeps the provider (and any unsaved ticks) on screen.
            if (this.treeData?.sourceId && shown.some(s => String(s.id) === String(this.treeData.sourceId))) {
                select.value = String(this.treeData.sourceId);
            } else {
                select.value = String(shown[0].id);
                this.loadContentTree(shown[0].id);
            }
        } catch (err) {
            console.error('Error loading content sources:', err);
            if (!this.treeData?.groups?.length) {
                UI.setState(this.contentTree, 'error', 'The providers could not be loaded.', { run: () => this.loadContentSources() });
            }
        }
    }

    /**
     * Load content tree for a source
     * Checked = Visible, Unchecked = Hidden
     *
     * 0121 (W2.1): one request, GET /api/sources/:id/catalogue?type=live (0120) -
     * every category and channel of the source, hidden ones included, with their
     * hidden flags - instead of the Xtream-emulation routes plus /channels/hidden.
     *
     * #656: a channel is known here by its group and `key`, which last; its `itemId` is a line in the provider's list.
     * `ticks` (unsavedTicks) are put back on the list just read; `read` is that list when the caller has it.
     */
    async loadContentTree(sourceId, ticks = null, read = null) {
        // #176: the previous provider's new-group list goes at once (its buttons would act on the wrong provider).
        this.clearNewGroups();
        // #174: an Undo belongs to the provider it was saved on.
        if (this.undoSnapshot && String(this.undoSnapshot.sourceId) !== String(sourceId)) {
            this.undoSnapshot = null;
            this.showUndo(false);
        }
        UI.setState(this.contentTree, 'loading', 'Loading the groups and channels…');
        this.treeData = { type: 'channels', sourceId, groups: [] };
        if (!ticks) {
            this.expandedGroups.clear();
            this.recheck = null;
        }
        this.unplaced = ticks; // until they are on the list read

        try {
            const { categories = [], channels = [] } = read || await API.sources.catalogue(sourceId);
            const { idOf, aliasOf, count } = SourceManager.channelIds(channels);

            // The saved state, keyed as the save and bulk routes expect it
            this.hiddenSet = new Set([
                ...categories.filter(c => c.hidden).map(c => `group:${c.id}`),
                ...channels.filter(ch => ch.hidden).map(ch => `channel:${idOf(ch)}`)
            ]);
            this.originalHiddenSet = new Set(this.hiddenSet); // Track original state for diffing
            // Groups in the provider's category order; a channel whose category is
            // not listed gets a group of its own, after them. Empty categories are
            // left out, as before.
            const groupMap = new Map();
            for (const cat of categories) {
                groupMap.set(String(cat.id), { id: String(cat.id), name: cat.name || String(cat.id), categoryId: cat.id, sport: cat.sport === true, type: 'group', items: [] });
            }
            for (const ch of channels) {
                const key = ch.categoryId !== null && ch.categoryId !== undefined ? String(ch.categoryId) : 'Uncategorized';
                if (!groupMap.has(key)) {
                    groupMap.set(key, { id: key, name: key, categoryId: ch.categoryId ?? null, type: 'group', items: [] });
                }
                groupMap.get(key).items.push({ id: idOf(ch), alias: aliasOf(ch), itemId: String(ch.id), categoryId: ch.categoryId ?? null, key: ch.key, seen: count(ch), name: ch.name || 'Unknown', number: ch.number ?? null, type: 'channel' });
            }
            this.treeData.groups = [...groupMap.values()].filter(g => g.items.length > 0);
            if (ticks) this.hiddenSet = this.lay(this.originalHiddenSet, ticks);
            this.unplaced = null;

            this.renderTree();
            this.updateSaveLabel();
            this.loadNewGroups(sourceId);

        } catch (err) {
            console.error('Error loading content tree:', err);
            UI.setState(this.contentTree, 'error', 'The groups and channels could not be loaded.', { run: () => this.loadContentTree(sourceId, ticks) });
        }
    }

    /**
     * Get groups filtered by search query
     */
    getFilteredGroups() {
        if (!this.treeData?.groups) return [];
        if (!this.searchQuery) return this.treeData.groups;

        return this.treeData.groups
            .map(group => {
                // Check if group name matches
                const groupMatches = group.name.toLowerCase().includes(this.searchQuery);

                // Filter items that match
                const matchingItems = group.items.filter(item =>
                    item.name.toLowerCase().includes(this.searchQuery)
                );

                // Include group if name matches OR has matching items
                if (groupMatches || matchingItems.length > 0) {
                    return { ...group, items: groupMatches ? group.items : matchingItems };
                }
                return null;
            })
            .filter(Boolean);
    }

    /**
     * Render the full tree based on current state
     */
    renderTree() {
        const groups = this.getFilteredGroups();

        if (!groups.length) {
            UI.setState(this.contentTree, 'empty', this.searchQuery
                ? { title: 'No groups or channels match', detail: 'Try a different search term.' }
                : { title: 'This provider has no live channels yet', detail: 'Sync it under Settings → Providers.' });
            return;
        }

        const html = groups.map(group => this.getGroupHtml(group)).join('');
        this.contentTree.innerHTML = html;

        // Attach event listeners
        this.attachTreeListeners(this.contentTree);
    }

    /**
     * Get HTML for a group (and its items if expanded)
     */
    groupItemType() {
        return 'group';
    }

    getGroupHtml(group) {
        const isExpanded = this.expandedGroups.has(group.id);

        // The category's own record is authoritative. Deriving this from the
        // children instead let the two drift apart: a category could be hidden
        // in the database while its checkbox showed ticked because some
        // channels beneath it were visible, and because the displayed state
        // already matched what the user wanted, no change was ever saved. The
        // server filters on the category record, so those channels vanished
        // from Live TV with nothing in the UI to explain it.
        const groupKey = `${this.groupItemType()}:${group.categoryId}`;
        const checked = group.categoryId
            ? !this.hiddenSet.has(groupKey)
            : group.items.some(item => !this.hiddenSet.has(`${item.type}:${item.id}`));

        let itemsHtml = '';
        if (isExpanded) {
            itemsHtml = `<div class="content-channels">
                ${group.items.map(item => {
                const itemHidden = this.hiddenSet.has(`${item.type}:${item.id}`);
                return `
                    <label class="checkbox-label channel-item" title="${UI.escape(item.name)}">
                        <input type="checkbox" class="channel-checkbox" 
                               data-type="${UI.escape(String(item.type))}" 
                               data-id="${UI.escape(String(item.id))}" 
                               data-source-id="${this.treeData.sourceId}" 
                               ${!itemHidden ? 'checked' : ''}>
                        <span class="channel-name">${item.number !== null && item.number !== undefined ? `<span class="channel-number pig-amount">${UI.escape(item.number || '')}</span> ` : ''}${UI.escape(item.name)}</span>
                    </label>`;
            }).join('')}
            </div>`;
        }

        return `
            <div class="content-group ${isExpanded ? '' : 'collapsed'}" data-group-id="${UI.escape(group.id)}">
                <div class="content-group-header">
                    <span class="group-expander">${Icons.chevronDown}</span>
                    <label class="checkbox-label" onclick="event.stopPropagation()">
                        <input type="checkbox" class="group-checkbox" 
                               data-type="group" 
                               data-id="${UI.escape(group.id)}" 
                               data-source-id="${this.treeData.sourceId}" 
                               ${checked ? 'checked' : ''}>
                        <span class="group-name">${UI.escape(group.name)} (${group.items.length})</span>
                    </label>
                    ${group.categoryId !== null && group.categoryId !== undefined ? this.sportToggleHtml(group) : ''}
                </div>
                ${itemsHtml}
            </div>
        `;
    }

    /**
     * 0146 (C-H): the category's Sport toggle. Unlike visibility it saves at
     * once (PUT /api/library/categories/sport): it is one flag, not part of
     * the Save diff. Since 0148 (C-I) a sport category is one signal for sport
     * recognition: its channels' live-looking programmes count as sport.
     */
    sportToggleHtml(group) {
        return `<button type="button" class="btn btn-sm btn-ghost sport-toggle${group.sport ? ' active' : ''}"
                        data-category-id="${UI.escape(group.categoryId || '')}"
                        aria-pressed="${group.sport ? 'true' : 'false'}"
                        title="Sport category: a live-looking programme on its channels (Live, vs, v) counts as sport (Settings → Sport)">Sport</button>`;
    }

    async toggleSport(button) {
        const group = (this.treeData?.groups || []).find(g => String(g.categoryId) === button.dataset.categoryId);
        if (!group) return;
        const want = !group.sport;
        button.disabled = true;
        try {
            const res = await API.library.setCategorySport(this.treeData.sourceId, group.categoryId, want);
            group.sport = res && res.sport === true;
        } catch (err) {
            console.error('Error saving sport category:', err);
            UI.toast(UI.errorText(err, 'Could not save the sport category.'), { kind: 'error' });
        }
        button.disabled = false;
        button.classList.toggle('active', group.sport);
        button.setAttribute('aria-pressed', group.sport ? 'true' : 'false');
        button.textContent = 'Sport';
    }

    attachTreeListeners(container) {
        // Toggle group collapse
        container.querySelectorAll('.content-group-header').forEach(header => {
            header.addEventListener('click', (e) => {
                // Prevent triggering if clicking the checkbox/label directly (handled by its own listener/bubbling)
                if (e.target.closest('input') || e.target.closest('label')) return;

                const groupEl = header.closest('.content-group');
                const groupId = groupEl.dataset.groupId;
                this.toggleGroupExpand(groupId);
            });
        });

        // 0146: Sport toggle (saved at once; never expands the group)
        container.querySelectorAll('.sport-toggle').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleSport(btn);
            });
        });

        // Toggle visibility
        container.querySelectorAll('input[type="checkbox"]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                if (cb.classList.contains('group-checkbox')) {
                    this.toggleGroupChildren(cb);
                } else {
                    this.toggleVisibility(cb);
                }
            });
        });
    }

    toggleGroupExpand(groupId) {
        if (this.expandedGroups.has(groupId)) {
            this.expandedGroups.delete(groupId);
        } else {
            this.expandedGroups.add(groupId);
        }

        // Re-render only this group - use filtered groups to respect search
        const groupEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(groupId)}"]`);
        if (groupEl) {
            const filteredGroups = this.getFilteredGroups();
            const group = filteredGroups.find(g => g.id === groupId);
            if (group) {
                const newHtml = this.getGroupHtml(group);
                groupEl.outerHTML = newHtml;

                // Re-attach listeners to the new element
                const newEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(groupId)}"]`);
                if (newEl) this.attachTreeListeners(newEl);
            }
        }
    }

    /**
     * Toggle visibility of a single item (LOCAL STATE ONLY - use Save to persist)
     * Checked = show (remove from hidden), Unchecked = hide (add to hidden)
     */
    toggleVisibility(checkbox) {
        const itemType = checkbox.dataset.type;
        const itemId = checkbox.dataset.id;
        const isVisible = checkbox.checked;

        // Update local state only (will be persisted when Save is clicked)
        const key = `${itemType}:${itemId}`;
        if (isVisible) {
            this.hiddenSet.delete(key);
        } else {
            this.hiddenSet.add(key);
        }
        // #59: a channel can only be seen when its group is shown too, so showing one channel of a hidden group shows
        // the group, and Save keeps its other channels hidden one by one.
        const owner = this.treeData.groups.find(g => g.items.some(i => `${i.type}:${i.id}` === key));
        if (isVisible && owner?.categoryId) this.hiddenSet.delete(`${this.groupItemType()}:${owner.categoryId}`);
        this.updateSaveLabel();

        // Update parent group checkbox to reflect derived state
        const groupEl = checkbox.closest('.content-group');
        if (groupEl) {
            const groupCheckbox = groupEl.querySelector('.group-checkbox');
            if (groupCheckbox) {
                const groupId = groupEl.dataset.groupId;
                const group = this.treeData.groups.find(g => g.id === groupId);
                if (group) {
                    const hasVisibleChild = group.items.some(item => !this.hiddenSet.has(`${item.type}:${item.id}`));
                    groupCheckbox.checked = hasVisibleChild;
                }
            }
        }
    }

    /**
     * Toggle all children of a group (LOCAL STATE ONLY - use Save to persist)
     */
    toggleGroupChildren(groupCb) {
        // #59: keyed by the group's id; two groups with the same name are two groups.
        const group = this.treeData.groups.find(g => g.id === groupCb.dataset.id);
        if (!group) return;

        const isChecked = groupCb.checked;

        const groupItemType = this.groupItemType();

        // Update state for the GROUP itself (if it has a categoryId)
        if (group.categoryId) {
            const groupKey = `${groupItemType}:${group.categoryId}`;
            if (isChecked) {
                this.hiddenSet.delete(groupKey);
            } else {
                this.hiddenSet.add(groupKey);
            }
        }

        // Update state for all children
        group.items.forEach(item => {
            const key = `${item.type}:${item.id}`;
            if (isChecked) {
                this.hiddenSet.delete(key);
            } else {
                this.hiddenSet.add(key);
            }
        });

        // Re-render group to update all checkboxes
        const groupEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(group.id)}"]`);
        if (groupEl) {
            groupEl.outerHTML = this.getGroupHtml(group);
            const newEl = this.contentTree.querySelector(`.content-group[data-group-id="${CSS.escape(group.id)}"]`);
            if (newEl) this.attachTreeListeners(newEl);
        }
    }

    /**
     * #16: Show all / Hide all act on what the filter shows, as pending edits like every other tick; Save applies them
     * (asking first when it is many). Before 0357 they saved at once, ignored the filter and could not be undone.
     */
    setAllVisibility(visible) {
        if (!this.treeData || !this.treeData.groups) return;
        const groupItemType = this.groupItemType();
        for (const shown of this.getFilteredGroups()) {
            const group = this.treeData.groups.find(g => g.id === shown.id) || shown;
            const whole = shown.items.length === group.items.length;
            for (const item of shown.items) {
                const key = `${item.type}:${item.id}`;
                if (visible) this.hiddenSet.delete(key); else this.hiddenSet.add(key);
            }
            if (!group.categoryId) continue;
            const groupKey = `${groupItemType}:${group.categoryId}`;
            if (visible) this.hiddenSet.delete(groupKey); // its other channels stay hidden one by one (#59)
            else if (whole || group.items.every(i => this.hiddenSet.has(`${i.type}:${i.id}`))) this.hiddenSet.add(groupKey);
        }
        this.renderTree();
        this.updateSaveLabel();
    }

    /** The Save button says how many changes are waiting. */
    updateSaveLabel() {
        const saveBtn = document.getElementById('content-save');
        if (!saveBtn || saveBtn.disabled) return;
        const { show, hide } = this.pendingCounts();
        const n = show + hide;
        saveBtn.textContent = n ? `Save ${n.toLocaleString()} change${n === 1 ? '' : 's'}` : SourceManager.SAVE_LABEL;
    }

    /** #16: put back exactly what was hidden before the last save. */
    async undoLastSave() {
        if (!this.undoSnapshot || !this.treeData || this.saving) return;
        if (this.unplaced) return; // the list could not be read (it says so, with Try again): there is nothing to undo on yet
        if (String(this.undoSnapshot.sourceId) !== String(this.treeData.sourceId)) { // #174
            this.undoSnapshot = null;
            this.showUndo(false);
            return;
        }
        this.hiddenSet = this.lay(this.originalHiddenSet, this.undoSnapshot.hidden);
        this.undoSnapshot = null;
        await this.saveContentChanges({ confirmed: true, undo: true });
    }

    showUndo(visible) {
        const undo = document.getElementById('content-undo');
        if (undo) undo.hidden = !visible;
    }

    /**
     * Save all content visibility changes to the server
     */
    async saveContentChanges({ confirmed = false, undo = false } = {}) {
        if (!this.treeData) {
            UI.toast('No content loaded to save.', { kind: 'error' });
            return;
        }
        if (this.saving) return; // #175: one save at a time
        const again = this.recheck?.sourceId === this.treeData.sourceId ? this.recheck : null;
        if (again && !await this.readSavedAgain()) return;
        // #16: a large change says what it will do before it does it.
        const counts = this.pendingCounts();
        if (!confirmed && counts.show + counts.hide > 50) {
            const parts = [];
            if (counts.show) parts.push(`show ${counts.show.toLocaleString()} hidden channel${counts.show === 1 ? '' : 's'}`);
            if (counts.hide) parts.push(`hide ${counts.hide.toLocaleString()} shown channel${counts.hide === 1 ? '' : 's'}`);
            const sentence = parts.join(' and ');
            const ok = window.confirm(`${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}? Each shown channel gets a number and appears in the guide on every device. You now show ${counts.before.toLocaleString()} channels; this makes ${counts.after.toLocaleString()}.`);
            if (!ok) return;
        }
        const before = again ? again.hidden : this.stateIn(this.originalHiddenSet); // finishing a save: Undo goes to before it began
        // #175: the save sends, and afterwards records as saved, exactly the selection it started with; ticks made
        // while it runs stay unsaved for the next Save.
        const target = new Set(this.hiddenSet);
        const savedSource = this.treeData.sourceId;
        this.saving = true;
        let sent = 0; // requests answered: a save that fails after one is half done

        const saveBtn = document.getElementById('content-save');
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
        }

        try {
            const sourceId = this.treeData.sourceId;
            const itemsToShow = [];
            const itemsToHide = [];
            const hideKeys = new Set();

            // Only collect items that have CHANGED from their original state
            // Track group changes for redundancy check
            const changedGroups = new Map(); // categoryId -> isHidden

            // First pass: Identify all changed groups
            this.treeData.groups.forEach(group => {
                const groupItemType = this.groupItemType();

                if (group.categoryId) {
                    const groupKey = `${groupItemType}:${group.categoryId}`;
                    const isGroupNowHidden = target.has(groupKey);
                    const wasGroupHidden = this.originalHiddenSet.has(groupKey);

                    if (isGroupNowHidden !== wasGroupHidden) {
                        changedGroups.set(group.categoryId, isGroupNowHidden);
                        if (isGroupNowHidden) {
                            itemsToHide.push({ sourceId, itemType: groupItemType, itemId: String(group.categoryId) });
                        } else {
                            itemsToShow.push({ sourceId, itemType: groupItemType, itemId: String(group.categoryId) });
                        }
                    }
                }
            });

            // Second pass: Process items, skipping if redundant with group change
            this.treeData.groups.forEach(group => {
                const groupIsChanging = changedGroups.has(group.categoryId);
                const groupNewState = changedGroups.get(group.categoryId); // true = hiding, false = showing

                group.items.forEach(item => {
                    const key = `${item.type}:${item.id}`;
                    const isNowHidden = target.has(key);
                    const wasHidden = this.originalHiddenSet.has(key);

                    // Only send if state changed
                    if (isNowHidden !== wasHidden) {
                        // Check for redundancy:
                        // If group is changing to the SAME state as the item, skip the item
                        // The backend cascade will handle it.
                        if (groupIsChanging && groupNewState === isNowHidden) {
                            return;
                        }

                        if (isNowHidden) {
                            itemsToHide.push(this.itemRequest(sourceId, item));
                            hideKeys.add(key);
                        } else {
                            itemsToShow.push(this.itemRequest(sourceId, item));
                        }
                    }
                });
            });

            // #59: showing a group shows every channel in it on the server (it cascades), so the ones still unticked
            // are hidden again one by one, after the shows.
            this.treeData.groups.forEach(group => {
                if (changedGroups.get(group.categoryId) !== false) return;
                group.items.forEach(item => {
                    const key = `${item.type}:${item.id}`;
                    if (target.has(key) && !hideKeys.has(key)) {
                        itemsToHide.push(this.itemRequest(sourceId, item));
                        hideKeys.add(key);
                    }
                });
            });

            // Check if there are any changes (none after a save whose answer was lost: that one did it all)
            if (!again && itemsToShow.length === 0 && itemsToHide.length === 0) {
                if (saveBtn) {
                    saveBtn.textContent = 'No changes';
                    setTimeout(() => {
                        saveBtn.textContent = SourceManager.SAVE_LABEL;
                        saveBtn.disabled = false;
                    }, 1500);
                }
                return;
            }

            // Batch large operations to avoid timeouts (5000 items per batch)
            const BATCH_SIZE = 5000;

            const processBatches = async (items, apiFn) => {
                for (let i = 0; i < items.length; i += BATCH_SIZE) {
                    const batch = items.slice(i, i + BATCH_SIZE);
                    await apiFn(batch);
                    sent++;

                    // Update button with progress
                    if (saveBtn) {
                        const progress = Math.round(((i + batch.length) / items.length) * 100);
                        saveBtn.textContent = `Saving ${progress}%`;
                    }
                }
            };

            // Process show and hide operations sequentially to avoid overwhelming the server
            if (itemsToShow.length > 0) {
                await processBatches(itemsToShow, API.channels.bulkShow);
            }
            if (itemsToHide.length > 0) {
                await processBatches(itemsToHide, API.channels.bulkHide);
            }

            // Update originalHiddenSet to reflect saved state
            this.originalHiddenSet = target;
            this.recheck = null;
            // #16: one step back is offered until the next save (an Undo is not itself undone).
            this.undoSnapshot = undo ? null : { sourceId: savedSource, hidden: before };
            this.showUndo(!undo);

            // Sync Channel List (it lists only visible channels, so reload it)
            try {
                if (window.app?.channelList?.loadChannels) {
                    await window.app.channelList.loadChannels();
                }
            } catch (e) {
                console.warn('[SourceManager] Channel list sync failed:', e);
            }

            if (saveBtn) {
                saveBtn.textContent = 'Saved';
                setTimeout(() => {
                    saveBtn.textContent = SourceManager.SAVE_LABEL;
                    saveBtn.disabled = false;
                }, 1500);
            }

        } catch (err) {
            console.error('Error saving content changes:', err);
            UI.toast(UI.errorText(err, sent ? err.status >= 400 && err.status < 500 ? 'Only some of the changes were saved.' : 'Only some of the changes were saved. Press Save again for the rest.' : 'Could not save the changes.'), { kind: 'error' });
            if (saveBtn) {
                saveBtn.textContent = SourceManager.SAVE_LABEL;
                saveBtn.disabled = false;
            }
            // #656: a channel ticked here is not in the provider's list any more: the list is read again, with the other ticks.
            // #661: half done, or no answer to say what was: the next Save reads what is saved first (readSavedAgain). Showing a
            // group shows all its channels, so every tick is compared with it, not only the ones that were changed.
            const refused = err.status >= 400 && err.status < 500;
            if (this.treeData.sourceId !== savedSource) return;
            if (again || sent || !refused) this.recheck = { sourceId: savedSource, hidden: before };
            if (err.code === 'channel-list-changed') await this.loadContentTree(savedSource, sent ? this.allTicks() : this.unsavedTicks());
        } finally {
            this.saving = false;
        }
    }
}

/** The Save button when nothing is waiting (index.html says the same). */
SourceManager.SAVE_LABEL = 'Save content changes';

// Export
window.SourceManager = SourceManager;
