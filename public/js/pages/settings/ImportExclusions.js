/**
 * Settings › Providers › Groups never imported (R8, pilot).
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `importExclusions`; `page` is that page (#64).
 */
class ImportExclusionSettings {
    constructor(page) {
        this.page = page;
        this._listed = null; // the provider whose groups are on screen; null while they load or after they failed to
        this._asked = null; // the newest request for groups
    }

    /** R8 (pilot): the provider picker and its groups, with what each holds or skipped. */
    async loadImportExclusions() {
        const select = document.getElementById('import-exclusions-provider');
        if (!select) return;
        if (!this._importExclusionsWired) {
            this._importExclusionsWired = true;
            select.addEventListener('change', () => this.renderImportExclusions(select.value));
            document.getElementById('import-exclusions-save')?.addEventListener('click', () => this.saveImportExclusions());
        }
        this._listed = null; // opened again: what is on screen may be replaced by an error, and an answer on its way is out of date
        this._asked = null;
        try {
            const providers = await API.sources.providers();
            const current = select.value;
            select.innerHTML = providers.map(p => `<option value="${p.id}">${UI.escape(p.name)}</option>`).join('');
            if (current && providers.some(p => String(p.id) === current)) select.value = current;
            if (select.value) await this.renderImportExclusions(select.value);
        } catch (err) {
            console.error('Failed to load import exclusions:', err);
            this._listed = null; // an earlier opening may have listed its groups meanwhile: this error replaces them
            this._asked = null;
            UI.setState(document.getElementById('import-exclusions-list'), 'error', 'The providers could not be loaded.', { run: () => this.loadImportExclusions() });
        }
    }

    async renderImportExclusions(sourceId) {
        const list = document.getElementById('import-exclusions-list');
        if (!list || !sourceId) return;
        const asked = this._asked = {}; // only the newest request may draw: two for one provider can overlap
        const chosen = () => this._asked === asked && document.getElementById('import-exclusions-provider')?.value === String(sourceId);
        this._listed = null;
        UI.setState(list, 'loading');
        try {
            const { groups } = await API.sources.importExclusions(sourceId);
            if (!chosen()) return; // another provider was picked, or the groups asked for again: that answer is on its way
            if (!groups.length) { UI.setState(list, 'empty', { title: 'No live groups yet', detail: 'Sync this provider first (its card, above).' }); return; }
            list.innerHTML = groups.map(g => {
                const size = g.excluded
                    ? (g.skippedAtLastSync == null ? 'excluded from the next sync' : `${g.skippedAtLastSync} skipped at the last sync`)
                    : `${g.imported} channels`;
                return `<label class="setting-item import-exclusion">
                    <input type="checkbox" value="${UI.escape(g.id)}" ${g.excluded ? 'checked' : ''}>
                    <span>${UI.escape(g.name)}</span> <span class="hint">${UI.escape(size)}</span>
                </label>`;
            }).join('');
            this._listed = String(sourceId);
        } catch (err) {
            console.error('Import exclusion groups failed to load:', err);
            if (!chosen()) return;
            UI.setState(list, 'error', 'The groups could not be loaded.', { run: () => this.renderImportExclusions(sourceId) });
        }
    }

    async saveImportExclusions() {
        const select = document.getElementById('import-exclusions-provider');
        const status = document.getElementById('import-exclusions-status');
        // The ticks on screen are the whole list that is saved: with none loaded, it would clear what is excluded now.
        if (!select?.value || this._listed !== select.value) {
            if (status) status.textContent = 'Nothing was saved: this provider’s groups are not loaded.';
            return;
        }
        const ids = [...document.querySelectorAll('#import-exclusions-list input[type="checkbox"]:checked')].map(i => i.value);
        try {
            await API.sources.setImportExclusions(select.value, ids);
            if (status) status.textContent = 'Saved. It applies at the next sync.';
        } catch (err) {
            if (status) status.textContent = UI.errorText(err, 'The excluded groups were not saved.');
        }
    }
}
