/**
 * Settings Page Controller: the tabs, the address, the one save model and which panel loads what. Each panel is a class
 * of its own (pages/settings/, ProvidersSettings, BackupLinksSettings, SportSettings), made here (#64).
 */

class SettingsPage {
    constructor(app) {
        this.app = app;
        this.tabs = document.querySelectorAll('.tabs .tab');
        this.tabContents = document.querySelectorAll('.tab-content');

        this.makePanels();
        this.init();
    }

    /** The panels of pages/settings/. Each finds its own part of the page, and none does anything until init(). */
    makePanels() {
        this.player = new PlayerSettings(this);
        this.transcoding = new TranscodingSettings(this);
        this.hardware = new HardwareSettings(this);
        this.lineup = new LineupSettings(this);
        this.epgMatching = new EpgMatchingSettings(this);
        this.sportPreview = new SportPreviewSettings(this);
        this.recording = new RecordingSettings(this);
        this.appearance = new AppearanceSettings(this);
        this.devices = new DeviceSettings(this);
        this.users = new UserSettings(this);
        this.importExclusions = new ImportExclusionSettings(this);
    }

    init() {
        // Tab switching
        this.tabs.forEach(tab => {
            tab.addEventListener('click', () => this.switchTab(tab.dataset.tab));
        });
        document.querySelectorAll('.subtabs .subtab').forEach(sub => {
            sub.addEventListener('click', () => this.switchTab(sub.dataset.subtab));
        });
        // #276 (B7): the tab strips are ARIA tablists (role in index.html; each tab's role and state here, since other tests
        // pin the buttons' markup): one Tab stop each, arrow keys (and Home/End) move and select.
        document.querySelectorAll('#page-settings [role="tablist"]').forEach(list => {
            list.querySelectorAll('.tab, .subtab').forEach(t => {
                t.setAttribute('role', 'tab');
                t.setAttribute('aria-selected', String(t.classList.contains('active')));
                t.tabIndex = t.classList.contains('active') ? 0 : -1;
            });
            list.addEventListener('keydown', (e) => {
                const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1, Home: 'first', End: 'last' };
                if (!(e.key in keys)) return;
                const tabs = [...list.querySelectorAll('[role="tab"]')].filter(t => t.offsetParent !== null);
                const i = tabs.indexOf(document.activeElement);
                if (i < 0) return;
                e.preventDefault();
                const k = keys[e.key];
                const next = k === 'first' ? tabs[0] : k === 'last' ? tabs[tabs.length - 1] : tabs[(i + k + tabs.length) % tabs.length];
                next.click();
                next.focus();
            });
        });

        // Player settings
        this.player.initPlayerSettings();

        // Transcoding settings
        this.transcoding.initTranscodingSettings();

        // User management (admin only)
        this.users.initUserManagement();

        // Recording / UI tabs
        this.hardware.initHwDecodeSettings();
        // #276: these panels show their controls only once the server's values are in them.
        SettingsPage.lockPanel(document.getElementById('tab-transcode'), 'loading');
        SettingsPage.lockPanel(document.getElementById('tab-recording'), 'loading');
        this.devices.initDevices();
        this.recording.initRecordingSettings();
        this.appearance.initUiSettings();
        this.lineup.initLineup();
        this.epgMatching.initEpgMatching();
        this.sportPreview.initSports();
        this.providers = new ProvidersSettings();
        this.backupLinks = new BackupLinksSettings();
        // #199 (D-41): what this account follows, a panel of its own (#64)
        this.sportFollow = new SportFollowSettings(document.getElementById('sport-follow-settings'), { currentUser: () => this.app.currentUser });
        document.getElementById('links-back')?.addEventListener('click', () => this.switchTab('providers'));
    }

    /** 0182: the backup links of one provider, opened from its card. */
    showBackupLinks(providerId) {
        if (providerId != null) this.backupLinks.filters.backupSourceId = String(providerId);
        this.switchTab('backuplinks');
    }

    /**
     * #64: the one save model for a single switch or list in Settings: it saves the moment it is changed (a form of
     * several fields, such as a provider, a user or the recording settings, has a Save button instead). `save()` does
     * the saving and throws on failure; a notice says why, never a silent flip-back. `status` (optional) says "Saved".
     *
     * Saves of one setting (`key`) go one at a time, in the order made, and the page keeps the last value the server
     * confirmed (`saved`: what it held before this change, used when nothing for the key is on its way). Only the
     * latest change decides what the control shows: if it fails, `show(value)` puts the control (and any copy) back to
     * that confirmed value, never to one captured before a later success. An earlier change that fails while a later
     * one waits only says so. `save(value, latest)` may resolve the value the server kept (else `value` counts);
     * `latest()` says whether no newer change has been made since. Without `show` (a switch turned off because another was) nothing is put back.
     * Resolves true when saved.
     */
    saveOnChange({ key, value, saved, save, show = null, status = null, tail = 'It is back to how it was.' }) {
        const states = (this._saveStates ||= new Map());
        let st = states.get(key);
        if (!st) states.set(key, (st = { confirmed: saved, seq: 0, pending: 0, chain: Promise.resolve() }));
        else if (!st.pending) st.confirmed = saved; // idle: what was loaded since is the truth
        const mine = ++st.seq;
        st.pending++;
        const run = async () => {
            const latest = () => mine === st.seq;
            try {
                const answer = await save(value, latest);
                st.confirmed = answer !== undefined ? answer : value;
                if (latest() && status) { status.textContent = 'Saved'; status.classList?.toggle('error', false); }
                return true;
            } catch (err) {
                const putBack = latest() && show;
                if (putBack) {
                    try { show(st.confirmed); } catch (e) { console.error('Could not put the setting back:', e); }
                }
                if (latest() && status) { status.textContent = ''; status.classList?.toggle('error', false); }
                UI.toast(SettingsPage.notSavedText(err, putBack || !show ? tail : ''), { kind: 'error' });
                return false;
            } finally {
                st.pending--;
            }
        };
        const result = st.chain.then(run);
        st.chain = result.catch(() => {});
        return result;
    }

    /**
     * #276: a panel whose controls a GET fills. 'loading': disabled and aria-busy; 'failed': still disabled (what they
     * show is not what the server holds); 'ready': each control back to the state it had before.
     */
    static lockPanel(panel, phase) {
        if (!panel) return;
        panel.setAttribute?.('aria-busy', phase === 'loading' ? 'true' : 'false');
        const controls = panel.querySelectorAll?.('[data-settings-values] input, [data-settings-values] select, '
            + '[data-settings-values] textarea, [data-settings-values] button') || [];
        controls.forEach(el => {
            if (phase !== 'ready') {
                if (el.dataset.lockedWas === undefined) el.dataset.lockedWas = el.disabled ? '1' : '0';
                el.disabled = true;
            } else if (el.dataset.lockedWas !== undefined) {
                el.disabled = el.dataset.lockedWas === '1';
                delete el.dataset.lockedWas;
            }
        });
    }

    /**
     * 0182: six tabs over the same panels. `name` is a tab or one of its panels:
     *   channels  one panel at a time, picked on the strip under the tabs
     *   playback, system  their panels one under the other
     *   backuplinks  belongs to Providers (opened from a backup's card)
     */
    switchTab(name, { history = 'push' } = {}) {
        const groups = SettingsPage.GROUPS;
        const tab = groups[name] ? name
            : (Object.keys(groups).find(g => groups[g].includes(name)) || (name === 'backuplinks' ? 'providers' : name));
        let panels = [name];
        if (tab === 'channels') {
            this.channelsPanel = groups.channels.includes(name) ? name : (this.channelsPanel || groups.channels[0]);
            panels = [this.channelsPanel];
        } else if (groups[tab]) {
            panels = groups[tab].filter(p => p !== 'users' || this.isAdmin());
        }
        panels.forEach(panel => this.loadPanel(panel));
        const select = (el, on) => {
            el.classList.toggle('active', on);
            el.setAttribute('aria-selected', String(on));
            el.tabIndex = on ? 0 : -1;
        };
        this.tabs.forEach(t => select(t, t.dataset.tab === tab));
        this.tabContents.forEach(c => c.classList.toggle('active', panels.some(p => c.id === `tab-${p}`)));
        document.getElementById('subtabs-channels')?.classList.toggle('hidden', tab !== 'channels');
        document.querySelectorAll('.subtabs .subtab').forEach(sub => select(sub, panels.includes(sub.dataset.subtab)));
        // #276 (C14): the tab is in the address (#settings/recording), so a reload and Back return to it.
        this.path = SettingsPage.pathFor(tab, tab === 'channels' ? this.channelsPanel : name);
        if (history !== 'none') this.app?.setLocation?.('settings', this.path, history);
        else if (this.app?.setLocation && typeof document !== 'undefined') document.title = this.app.titleFor('settings', this.path);
    }

    /** The tab open now as it reads in the address: "recording", "channels/lineup", "providers/backup-links". */
    currentPath() { return this.path || (this.isAdmin() ? 'providers' : 'playback'); }

    /** Open the tab an address names (Back, Forward, a link); an unknown one opens the default. */
    openPath(path) {
        const name = SettingsPage.PATHS[path] || SettingsPage.PATHS[this.currentPath()];
        this.switchTab(name, { history: 'none' });
    }

    /** What the title adds after "Settings": "Channels", "Channel numbers". */
    titleParts(path) {
        const [tab, sub] = String(path || this.currentPath()).split('/');
        const labels = SettingsPage.LABELS;
        return [labels[tab], sub && labels[`${tab}/${sub}`]].filter(Boolean);
    }

    isAdmin() {
        return this.app.currentUser?.role === 'admin';
    }

    /** #322: the Advanced block (encoder, GPU decode, CPU scale, User-Agent) is for admins only. */
    showAdminOnly() {
        const advanced = document.getElementById('transcode-advanced');
        if (advanced) advanced.hidden = !this.isAdmin();
    }

    /** What a panel needs fetched when it comes into view. */
    loadPanel(panel) {
        if (panel === 'transcode') { this.transcoding.loadTranscodeSettings(); this.hardware.loadHardwareInfo(); }
        if (panel === 'devices') this.devices.loadDevices();
        if (panel === 'recording') this.recording.loadRecordingSettings();
        if (panel === 'ui') this.appearance.loadUiSettings();
        if (panel === 'lineup' && !this.lineup.lineupEdits?.size) this.lineup.loadLineup(); // #128: typed numbers survive a tab switch
        if (panel === 'epg') this.epgMatching.loadEpgMatching();
        if (panel === 'sports') { this.sportFollow.load(); if (this.isAdmin()) this.sportPreview.loadSports(); }
        if (panel === 'providers') { this.providers.load(); if (this.isAdmin()) this.importExclusions.loadImportExclusions(); }
        if (panel === 'backuplinks') { if (this.backupLinks.stale) this.backupLinks.load(); else this.backupLinks.reload(); }
        if (panel === 'content') this.app.sourceManager.loadContentSources();
        if (panel === 'users') this.users.loadUsers();
    }

    async show(path) {
        // 0182: an admin lands on Providers the first time, a viewer on Playback; after that, on the tab they left.
        // #276: or on the tab the address names (a reload, a link, Back).
        const wanted = SettingsPage.PATHS[path] ? path : null;
        if (this.isAdmin()) {
            document.querySelectorAll('.tabs .admin-tab').forEach(t => { t.style.display = ''; });
            if (wanted && (wanted !== this.path || !this.openedOnce)) this.openPath(wanted);
            else if (!this.openedOnce) this.switchTab('providers', { history: 'none' });
            else if (document.getElementById('tab-providers')?.classList.contains('active')) this.providers.load();
        } else if (!this.openedOnce) {
            this.switchTab('playback', { history: 'none' });
        }
        this.openedOnce = true;
        this.showAdminOnly();

        // Refresh ALL player settings from server
        if (this.app.player?.settings) {
            const s = this.app.player.settings;

            // Player settings
            const arrowKeysToggle = document.getElementById('setting-arrow-keys');
            const epgRefreshSelect = document.getElementById('epg-refresh-interval');

            if (arrowKeysToggle) arrowKeysToggle.checked = s.arrowKeysChangeChannel;
            if (epgRefreshSelect) epgRefreshSelect.value = s.epgRefreshInterval || '24';
        }

        // Update EPG last refreshed display
        this.player.updateEpgLastRefreshed();
    }

    hide() {
        // Page is hidden
    }
}

/**
 * #64: why a setting was not saved, then what became of it: the server's own reason when it gave one (C-B), else
 * whether it could not be reached or could not save it.
 */
SettingsPage.notSavedText = (err, tail) => {
    const status = err && err.status;
    const why = status === undefined || status === null || status === 0 ? 'That setting was not saved: the server could not be reached.'
        : status >= 500 ? 'That setting was not saved: the server could not save it.' : 'That setting was not saved.';
    return `${UI.errorText(err, why)}${tail ? ` ${tail}` : ''}`;
};

/** #276 (C14): Settings places as they read in the address, and the tab or panel each one opens. */
SettingsPage.PATHS = {
    providers: 'providers', 'providers/backup-links': 'backuplinks',
    channels: 'channels', 'channels/content': 'content', 'channels/lineup': 'lineup', 'channels/epg': 'epg',
    playback: 'playback', recording: 'recording', sport: 'sports', system: 'system'
};
SettingsPage.LABELS = {
    providers: 'Providers', 'providers/backup-links': 'Backup links', channels: 'Channels',
    'channels/content': 'Manage content', 'channels/lineup': 'Channel numbers', 'channels/epg': 'EPG matching',
    playback: 'Playback', recording: 'Recording', sport: 'Sport', system: 'System'
};
/** The address part for a tab (and, in Channels, its panel). */
SettingsPage.pathFor = (tab, panel) => {
    if (tab === 'channels') return `channels/${['content', 'lineup', 'epg'].includes(panel) ? panel : 'content'}`;
    if (panel === 'backuplinks') return 'providers/backup-links';
    return tab === 'sports' ? 'sport' : tab;
};

SettingsPage.GROUPS = { channels: ['content', 'lineup', 'epg'], playback: ['player', 'transcode'], system: ['ui', 'devices', 'users'] };

window.SettingsPage = SettingsPage;
