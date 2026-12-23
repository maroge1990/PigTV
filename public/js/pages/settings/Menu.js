/**
 * Settings › the menu: one short line under each page's name saying its state ("4 sports · 5 follows", "2 providers").
 * Made by SettingsPage (pages/Settings.js) as `menu`; `page` is that page (#64). A line that cannot be read stays empty: the page
 * itself says what went wrong.
 */
class SettingsMenu {
    constructor(page) {
        this.page = page;
    }

    set(key, text) {
        const el = document.getElementById(`settings-state-${key}`);
        if (el && el.textContent !== text) el.textContent = text;
    }

    /** Read what the lines say. Each on its own, so one that fails or is slow holds up no other. */
    load() {
        const line = (key, ask, words) => ask().then(answer => this.set(key, words(answer)), err => console.warn(`Settings menu, ${key}:`, err.message));
        const user = this.page.app.currentUser;
        this.set('account', user?.username || '');
        this.appearance();
        const jobs = [
            line('sport', () => API.sports.follows(), SettingsMenu.sport),
            line('guide', () => API.library.categories(), SettingsMenu.guide)
        ];
        if (this.page.isAdmin()) {
            jobs.push(
                this.status(),
                line('channels', () => API.library.channels({ limit: 1 }), r => `${(r.total || 0).toLocaleString('en-AU')} shown`),
                line('devices', () => API.devices.getAll(), rows => `${rows.filter(d => !d.revoked_at).length} signed in`),
                line('users', () => API.users.getAll(), rows => SettingsMenu.count(rows.length, 'user'))
            );
        }
        return Promise.all(jobs);
    }

    appearance() {
        const names = { system: 'Match system', light: 'Light', dark: 'Dark' };
        this.set('appearance', names[window.Theme?.choice] || '');
    }

    async status() {
        try { this.fromStatus(await API.status.get({ details: false })); } catch (err) { console.warn('Settings menu, status:', err.message); }
    }

    /** The lines that come from GET /api/status: Status, Providers and Recording. Also called by StatusPage on each of its own reads. */
    fromStatus(s) {
        const watching = (s.sessions || []).length;
        this.set('status', [this.wrong(s) ? 'Needs attention' : 'All working', watching ? `${watching} watching` : ''].filter(Boolean).join(' · '));
        this.set('providers', SettingsMenu.count((s.providers || []).length, 'provider'));
        const free = s.recordingsFolder?.freeBytes;
        if (s.recordingsFolder?.ok === false) this.set('recording', 'Folder needs attention');
        else if (Number.isFinite(free)) this.set('recording', `${SettingsMenu.size(free)} free`);
    }

    /** Something Status puts at its top: a provider down or its account refused, the folder, a sync that failed, a recording left behind. */
    wrong(s) {
        return s.recordingsFolder?.ok === false
            || (s.providers || []).some(p => p.enabled !== false && (p.state === 'down' || p.expired || p.accountOk === false))
            || this.page.app.status.attentionLines(s).length > 0;
    }
}

SettingsMenu.count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
SettingsMenu.size = (bytes) => {
    const gb = bytes / 1024 ** 3;
    return gb >= 1024 ? `${(gb / 1024).toFixed(1)} TB` : gb >= 1 ? `${Math.round(gb)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
};
SettingsMenu.sport = (follows) => {
    const sports = follows.sports || [], names = sports.reduce((n, s) => n + s.teams.length, 0);
    return `${SettingsMenu.count(sports.length, 'sport')} · ${SettingsMenu.count(names, 'follow')}`;
};
SettingsMenu.guide = (rows) => {
    const shown = rows.filter(c => !c.hidden).length;
    return `${shown} categor${shown === 1 ? 'y' : 'ies'} shown`;
};
