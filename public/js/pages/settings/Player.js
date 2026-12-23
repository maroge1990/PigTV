/**
 * Settings › Playback › Player: the keyboard switch and the guide refresh (Providers), saved through the player, and when each provider last synced.
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `player`; `page` is that page (#64).
 */
class PlayerSettings {
    constructor(page) {
        this.page = page;
    }

    /**
     * #9 (0358): one setting at a time, and the result shown: "Saved" next to the page's status. #64: saved like every
     * other single control (saveOnChange): one save of a key at a time; if the latest is refused, the control and the
     * player's copy go back to the last value the server confirmed and a notice says why. `shown` turns a stored value into what the control shows; `after` runs once
     * it is back (a field that depends on it).
     */
    async savePlayerSetting(key, control, { shown = (v) => v ?? '', after = null } = {}) {
        const player = this.page.app.player;
        const settings = player.settings;
        const value = control.type === 'checkbox' ? control.checked : control.value;
        const saved = settings[key]; // what the server holds, while nothing for this key is on its way
        settings[key] = value;
        return this.page.saveOnChange({
            key: `player:${key}`, value, saved,
            status: document.getElementById('playback-settings-status'),
            save: async (v, latest) => {
                // This browser's own preferences (the arrow keys) the player keeps itself; the rest go to the server
                // one key at a time, and what it saved is what the player keeps (unless a newer change is on its way).
                if ((player.constructor?.LOCAL_KEYS || []).includes(key)) { await player.saveSettings([key]); return v; }
                const answer = await API.settings.update({ [key]: v });
                const kept = answer && typeof answer === 'object' && key in answer ? answer[key] : v;
                if (latest()) settings[key] = kept;
                return kept;
            },
            show: (v) => {
                settings[key] = v;
                if (control.type === 'checkbox') control.checked = v === true;
                else control.value = shown(v);
                if (after) after();
            }
        });
    }

    initPlayerSettings() {
        const arrowKeysToggle = document.getElementById('setting-arrow-keys');

        // Load current settings
        if (this.page.app.player?.settings) {
            arrowKeysToggle.checked = this.page.app.player.settings.arrowKeysChangeChannel;
        }

        // Arrow keys toggle
        arrowKeysToggle.addEventListener('change', () => {
            this.savePlayerSetting('arrowKeysChangeChannel', arrowKeysToggle);
        });

        // EPG refresh interval
        const epgRefreshSelect = document.getElementById('epg-refresh-interval');
        if (epgRefreshSelect && this.page.app.player?.settings) {
            // Load saved value from player settings
            epgRefreshSelect.value = this.page.app.player.settings.epgRefreshInterval || '24';

            // Save on change - server will restart its sync timer via PUT /api/settings
            epgRefreshSelect.addEventListener('change', () => {
                this.savePlayerSetting('epgRefreshInterval', epgRefreshSelect, { shown: (v) => v || '24' });
            });
        }

        // Update last refreshed display
        this.updateEpgLastRefreshed();
    }

    /**
     * Update the EPG last refreshed display
     */
    async updateEpgLastRefreshed() {
        const display = document.getElementById('epg-last-refreshed');
        if (!display) return;

        const ago = (ms) => {
            const mins = Math.floor((Date.now() - ms) / 60000);
            if (mins < 1) return 'just now';
            if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
            const hours = Math.floor(mins / 60);
            return hours < 24 ? `${hours} hour${hours === 1 ? '' : 's'} ago` : UI.dateTime(ms);
        };
        try {
            const data = await API.settings.syncStatus();
            // #61 (0368): per source, from what the server keeps (a restart no longer reads as "Just now"). A source
            // is as current as its oldest feed; a failed or held feed is named.
            if (Array.isArray(data.sources)) {
                const label = { epg: 'guide', all: 'channels', live: 'channels' };
                const lines = data.sources.map(src => {
                    const feeds = src.feeds || [];
                    if (!feeds.length) return `${src.name}: never`;
                    const bad = feeds.find(f => f.status !== 'success');
                    if (bad) return `${src.name}: ${label[bad.type] || bad.type} ${bad.status === 'held' ? 'held' : bad.status === 'syncing' ? 'syncing' : 'failed'} ${ago(bad.at)}`;
                    return `${src.name} ${ago(Math.min(...feeds.map(f => f.at)))}`;
                });
                display.textContent = lines.length ? lines.join(' · ') : 'No providers';
                display.title = data.sources.flatMap(src => (src.feeds || []).map(f => `${src.name} ${label[f.type] || f.type}: ${f.status}, ${UI.dateTime(f.at)}`)).join('\n');
            } else if (data.lastSyncTime) {
                const at = new Date(data.lastSyncTime).getTime();
                display.textContent = ago(at);
                display.title = UI.dateTime(at);
            } else {
                display.textContent = 'Never';
                display.title = 'Sync has not run yet since server started';
            }
        } catch (err) {
            console.error('Error fetching sync status:', err);
            display.title = '';
            UI.setState(display, 'error', 'The last sync time could not be loaded.', { run: () => this.updateEpgLastRefreshed() });
        }
    }
}
