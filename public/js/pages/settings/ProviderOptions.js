/**
 * Settings › Providers, under the cards: how often every provider syncs, and the User-Agent they are contacted with.
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `providerOptions`; `page` is that page (#64).
 */
class ProviderOptionSettings {
    constructor(page) {
        this.page = page;
        this.saved = {}; // what the server holds, as last read or saved
    }

    initProviderOptions() {
        for (const { id, key } of ProviderOptionSettings.OPTIONS) {
            const control = document.getElementById(id);
            control?.addEventListener('change', () => { this.save(key, control); this.showCustom(); });
        }
    }

    /** From one GET each time Providers opens. The controls stay off until it answers, and after a failed one (#276). */
    async loadProviderOptions() {
        const panel = document.getElementById('provider-options');
        const state = document.getElementById('provider-options-state');
        if (!panel) return;
        SettingsPage.lockPanel(panel, 'loading');
        let s;
        try {
            s = await API.settings.get();
        } catch (err) {
            console.error('Failed to load the provider options:', err);
            SettingsPage.lockPanel(panel, 'failed');
            UI.setState(state, 'error', 'The sync and User-Agent settings could not be loaded.', { run: () => this.loadProviderOptions() });
            return;
        }
        if (state) state.innerHTML = '';
        for (const { id, key, fallback } of ProviderOptionSettings.OPTIONS) {
            this.saved[key] = s[key] || fallback;
            const control = document.getElementById(id);
            if (control) control.value = this.saved[key];
        }
        SettingsPage.lockPanel(panel, 'ready');
        this.showCustom();
    }

    /** One key at a time (#9), under the one save model (#64). */
    save(key, control) {
        return this.page.saveOnChange({
            key, value: control.value, saved: this.saved[key],
            status: document.getElementById('provider-options-status'),
            save: async (v) => {
                const answer = await API.settings.update({ [key]: v });
                return (this.saved[key] = answer && key in answer ? answer[key] : v);
            },
            show: (v) => { control.value = v; this.showCustom(); }
        });
    }

    /** The text field for a User-Agent of your own shows only while Custom is chosen. */
    showCustom() {
        const row = document.getElementById('custom-user-agent-row');
        if (row) row.hidden = document.getElementById('setting-user-agent')?.value !== 'custom';
    }
}

ProviderOptionSettings.OPTIONS = [
    { id: 'epg-refresh-interval', key: 'epgRefreshInterval', fallback: '24' },
    { id: 'setting-user-agent', key: 'userAgentPreset', fallback: 'chrome' },
    { id: 'setting-user-agent-custom', key: 'userAgentCustom', fallback: '' }
];
