/**
 * Settings › Playback: In-stream recovery and Hot standby. The other playback switches are fixed (D-92).
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `playback`; `page` is that page (#64).
 */
class PlaybackSettings {
    constructor(page) {
        this.page = page;
    }

    initPlaybackSettings() {
        const relay = document.getElementById('setting-relay-enabled');
        const standby = document.getElementById('setting-standby-enabled');
        relay?.addEventListener('change', () => { this.save('relayEnabled', relay); this.syncStandby(); });
        standby?.addEventListener('change', () => this.save('standbyEnabled', standby));
    }

    /** #64: saved when changed; a failed save puts the switch back and says why. */
    save(key, el) {
        return this.page.saveOnChange({
            key, value: el.checked, saved: !el.checked,
            save: (v) => API.settings.update({ [key]: v }).then(() => v),
            show: (v) => { el.checked = v; this.syncStandby(); }
        });
    }

    /**
     * R12: the standby runs only while recovery is on. 0203: turning recovery off turns it off too, and saves that: ticked but
     * greyed read as "still on". If that save fails it stays off here, as the server treats it, and the notice says to check it.
     */
    syncStandby() {
        const relay = document.getElementById('setting-relay-enabled');
        const standby = document.getElementById('setting-standby-enabled');
        if (!relay || !standby) return;
        standby.disabled = !relay.checked;
        if (relay.checked || !standby.checked) return;
        standby.checked = false;
        this.page.saveOnChange({ key: 'standbyEnabled', value: false, saved: true,
            save: (v) => API.settings.update({ standbyEnabled: v }).then(() => v), tail: 'Check it before you rely on it.' });
    }

    /** #276: the switches stay off until the server's values are in them, and after a failed load, which offers Try again. */
    async loadPlaybackSettings() {
        const panel = document.getElementById('tab-playback');
        const state = document.getElementById('tab-playback-state');
        if (!panel) return;
        SettingsPage.lockPanel(panel, 'loading');
        UI.setState(state, 'loading', 'Loading the playback settings…');
        let s;
        try {
            s = await API.settings.get();
        } catch (err) {
            console.error('Failed to load the playback settings:', err);
            SettingsPage.lockPanel(panel, 'failed');
            UI.setState(state, 'error', 'The playback settings could not be loaded.', { run: () => this.loadPlaybackSettings() });
            return;
        }
        SettingsPage.lockPanel(panel, 'ready');
        if (state) state.innerHTML = '';
        const relay = document.getElementById('setting-relay-enabled');
        const standby = document.getElementById('setting-standby-enabled');
        if (relay) relay.checked = s.relayEnabled === true;
        // Never shown on while recovery is off: the server treats it as off then.
        if (standby) { standby.checked = s.standbyEnabled === true && s.relayEnabled === true; standby.disabled = s.relayEnabled !== true; }
    }
}
