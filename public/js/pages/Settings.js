/**
 * Settings Page Controller: the menu (two groups: Yours, and Server for admins), the address, the one save model and which
 * panel loads what. Each panel is a class of its own (pages/settings/, ProvidersSettings, BackupLinksSettings, SportSettings,
 * and StatusPage), made here (#64). On a phone the menu is a screen of its own and a row opens its page over it.
 */

class SettingsPage {
    constructor(app) {
        this.app = app;
        this.tabs = document.querySelectorAll('.settings-menu [data-tab]');
        this.tabContents = document.querySelectorAll('.tab-content');

        this.makePanels();
        this.init();
    }

    /** #settings itself is a place: the menu, on a phone (App.navigateTo). */
    get opensRoot() { return true; }

    /** The panels of pages/settings/. Each finds its own part of the page, and none does anything until init(). */
    makePanels() {
        this.menu = new SettingsMenu(this);
        this.guideCategories = new GuideCategorySettings(this);
        this.providerOptions = new ProviderOptionSettings(this);
        this.playback = new PlaybackSettings(this);
        this.hardware = new HardwareSettings(this);
        this.lineup = new LineupSettings(this);
        this.epgMatching = new EpgMatchingSettings(this);
        this.sportPreview = new SportPreviewSettings(this);
        this.recording = new RecordingSettings(this);
        this.appearance = new AppearanceSettings(this);
        this.devices = new DeviceSettings(this);
        this.users = new UserSettings(this);
        this.notifications = new NotificationSettings(this);
    }

    init() {
        // Tab switching
        this.tabs.forEach(tab => {
            tab.addEventListener('click', () => this.switchTab(tab.dataset.tab));
        });
        document.getElementById('settings-back')?.addEventListener('click', () => this.openMenu());
        document.getElementById('logout-btn')?.addEventListener('click', () => this.app.signOut());
        document.querySelectorAll('.subtabs .subtab').forEach(sub => {
            sub.addEventListener('click', () => this.switchTab(sub.dataset.subtab));
        });
        // #276 (B7): the strip in Channels is an ARIA tablist (role in index.html; each tab's role and state here, since other tests
        // pin the buttons' markup): one Tab stop each, arrow keys (and Home/End) move and select.
        document.querySelectorAll('#page-settings [role="tablist"]').forEach(list => {
            list.querySelectorAll('.subtab').forEach(t => {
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

        this.providerOptions.initProviderOptions();
        this.playback.initPlaybackSettings();
        this.notifications.initNotifications();
        this.users.initUserManagement(); // admin only
        // #276: these panels show their controls only once the server's values are in them.
        SettingsPage.lockPanel(document.getElementById('tab-playback'), 'loading');
        SettingsPage.lockPanel(document.getElementById('tab-recording'), 'loading');
        this.devices.initDevices();
        this.recording.initRecordingSettings();
        this.appearance.initUiSettings();
        this.guideCategories.initGuideCategories();
        this.lineup.initLineup();
        this.epgMatching.initEpgMatching();
        this.sportPreview.initSports();
        this.providers = new ProvidersSettings();
        this.backupLinks = new BackupLinksSettings();
        // #199 (D-41): what this account follows, a panel of its own (#64)
        this.sportFollow = new SportFollowSettings(document.getElementById('sport-follow-settings'), { currentUser: () => this.app.currentUser,
            onState: (follows) => { this.menu.set('sport', SettingsMenu.sport(follows)); this.app.pages.search?.followsRead(follows); } });
        document.getElementById('links-back')?.addEventListener('click', () => this.switchTab('providers'));
        window.matchMedia?.('(max-width: 767px)').addEventListener?.('change', (e) => this.widened(e));
    }

    /** #557: a phone turned wide while on the menu has a page beside it: the one left last is opened. */
    widened(e) {
        if (!e.matches && this.onMenu && this.app.currentPage === 'settings') this.openPath(this.path, 'none');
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
     * Open a page of the menu. `name` is a page (SettingsPage.PAGES) or one of its panels:
     *   channels  one panel at a time, picked on the strip above them
     *   backuplinks  belongs to Providers (opened from a backup's card)
     * An admin's page asked for by anyone else is Sport.
     */
    switchTab(name, { history = 'push' } = {}) {
        const pages = SettingsPage.PAGES;
        let tab = pages[name] ? name : Object.keys(pages).find(p => pages[p].panels.includes(name));
        if (!tab || (pages[tab].admin && !this.isAdmin())) name = tab = 'sport';
        let panels = pages[tab].panels.includes(name) && name !== tab ? [name] : pages[tab].panels;
        if (tab === 'channels') {
            this.channelsPanel = panels.length === 1 ? panels[0] : (this.channelsPanel || panels[0]);
            panels = [this.channelsPanel];
        } else if (tab === 'providers') panels = [panels.length === 1 ? panels[0] : 'providers'];
        else panels = pages[tab].panels;
        if (tab !== 'status') this.app.status?.hide();
        panels.forEach(panel => this.loadPanel(panel));
        this.tabs.forEach(t => {
            t.classList.toggle('active', t.dataset.tab === tab);
            if (t.dataset.tab === tab) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
        });
        this.tabContents.forEach(c => c.classList.toggle('active', panels.some(p => c.id === `tab-${p}`)));
        document.getElementById('subtabs-channels')?.classList.toggle('hidden', tab !== 'channels');
        document.querySelectorAll('.subtabs .subtab').forEach(sub => {
            const on = panels.includes(sub.dataset.subtab);
            sub.classList.toggle('active', on);
            sub.setAttribute('aria-selected', String(on));
            sub.tabIndex = on ? 0 : -1;
        });
        // #276 (C14): the page is in the address (#settings/recording), so a reload and Back return to it.
        const path = SettingsPage.pathFor(tab, panels[0]);
        const moved = path !== this.path;
        this.path = path;
        this.fromMenu = history === 'push' && !!this.onMenu; // #557: the entry before this one is the menu
        const title = document.getElementById('settings-page-title');
        if (title) title.textContent = pages[tab].label;
        const body = document.getElementById('settings-body');
        if (body && moved) body.scrollTop = 0;
        this.showMenu(false);
        if (history !== 'none') this.app?.setLocation?.('settings', this.path, history);
        else if (this.app?.setLocation && typeof document !== 'undefined') document.title = this.app.titleFor('settings', this.path);
    }

    /** On a phone the menu and the page take turns; wider, both show and this changes nothing to see. */
    showMenu(on) { this.onMenu = on; document.getElementById('page-settings')?.classList.toggle('on-menu', on); }

    /** The phone's way back from a page to the menu: the row it came from keeps the focus. */
    openMenu(history = 'push') {
        this.app.status?.hide();
        this.showMenu(true);
        this.menu.load();
        // #557: opened from the menu, the way back is the browser's own, so its Back does not reopen the page just left
        const back = this.fromMenu && history !== 'none';
        this.fromMenu = false;
        if (back) window.history.back();
        else if (history !== 'none') this.app.setLocation?.('settings', undefined, history);
        if (this.app.titleFor && typeof document !== 'undefined') document.title = this.app.titleFor('settings');
        [...this.tabs].find(t => t.classList.contains('active'))?.focus({ preventScroll: true });
    }

    /** The page open now as it reads in the address: "recording", "channels/lineup", "providers/backup-links". */
    currentPath() { return this.isPhone() ? undefined : this.path || 'sport'; }

    isPhone() { return !!window.matchMedia?.('(max-width: 767px)').matches; }

    /** Open the page an address names (Back, Forward, a link); an unknown one opens the page left last. */
    openPath(path, history = 'none') {
        if (!path && this.isPhone()) { this.openMenu(history); return; }
        this.switchTab(SettingsPage.PATHS[path] || SettingsPage.PATHS[this.path] || 'sport', { history: 'none' });
        // #557: an address Settings refuses (unknown, or an admin's) gives way to the one opened
        if (path && this.path !== path) this.app?.setLocation?.('settings', this.path, 'replace');
    }

    /** What the title adds after "Settings": "Channels", "Channel numbers". */
    titleParts(path) {
        const wanted = path || this.currentPath();
        if (!wanted) return [];
        const [tab, sub] = String(wanted).split('/');
        const labels = SettingsPage.LABELS;
        return [labels[tab], sub && labels[`${tab}/${sub}`]].filter(Boolean);
    }

    isAdmin() {
        return this.app.currentUser?.role === 'admin';
    }

    /** What a panel needs fetched when it comes into view. */
    loadPanel(panel) {
        if (panel === 'playback') this.playback.loadPlaybackSettings();
        if (panel === 'devices') this.devices.loadDevices();
        if (panel === 'recording') this.recording.loadRecordingSettings();
        if (panel === 'ui') this.appearance.loadUiSettings();
        if (panel === 'categories') this.guideCategories.loadGuideCategories();
        if (panel === 'account') this.showAccount();
        if (panel === 'status') { this.app.status.show(); this.notifications.loadNotifications(); }
        if (panel === 'lineup' && !this.lineup.lineupEdits?.size) this.lineup.loadLineup(); // #128: typed numbers survive a tab switch
        if (panel === 'epg') this.epgMatching.loadEpgMatching();
        if (panel === 'sports') this.sportFollow.load();
        if (panel === 'providers') { this.providers.load(); this.providerOptions.loadProviderOptions(); }
        if (panel === 'backuplinks') { if (this.backupLinks.stale) this.backupLinks.load(); else this.backupLinks.reload(); }
        if (panel === 'content') this.app.sourceManager.loadContentSources();
        if (panel === 'users') this.users.loadUsers();
    }

    showAccount() {
        const user = this.app.currentUser || {};
        document.getElementById('account-name').textContent = user.username || '';
        document.getElementById('account-role').textContent = user.role === 'admin' ? 'Admin' : 'Viewer';
    }

    async show(path) {
        const admin = document.getElementById('settings-group-admin');
        if (admin) admin.hidden = !this.isAdmin();
        // The page the address names, else the one left last (Sport the first time); on a phone, the menu.
        this.openPath(path);
        if (!this.isPhone() || path) this.menu.load(); // the phone's menu reads its own lines
    }

    hide() {
        this.app.status?.hide(); // Status asks the server every 5 s while it is on screen
        // #557: a pop-up of Settings does not stay over another page
        document.querySelectorAll?.('dialog[open]').forEach(d => d.close?.());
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

/** The menu's pages: the panels each one shows, and which are for admins only (the server's own checks stand behind this). */
SettingsPage.PAGES = {
    sport: { label: 'Sport', panels: ['sports'] },
    guide: { label: 'TV Guide', panels: ['categories'] },
    appearance: { label: 'Appearance', panels: ['ui'] },
    account: { label: 'Account', panels: ['account'] },
    about: { label: 'About', panels: ['about'] },
    status: { label: 'Status', panels: ['status'], admin: true },
    providers: { label: 'Providers', panels: ['providers', 'backuplinks'], admin: true },
    channels: { label: 'Channels', panels: ['content', 'lineup', 'epg'], admin: true },
    recording: { label: 'Recording', panels: ['recording'], admin: true },
    playback: { label: 'Playback', panels: ['playback'], admin: true },
    devices: { label: 'Devices', panels: ['devices'], admin: true },
    users: { label: 'Users', panels: ['users'], admin: true }
};
/** #276 (C14): Settings places as they read in the address, and the page or panel each one opens. */
SettingsPage.PATHS = {
    ...Object.fromEntries(Object.keys(SettingsPage.PAGES).map(p => [p, p])),
    'providers/backup-links': 'backuplinks', 'channels/content': 'content', 'channels/lineup': 'lineup', 'channels/epg': 'epg',
    system: 'appearance' // before the menu: Appearance, Devices and Users on one tab
};
SettingsPage.LABELS = {
    ...Object.fromEntries(Object.entries(SettingsPage.PAGES).map(([p, { label }]) => [p, label])),
    'providers/backup-links': 'Backup links', 'channels/content': 'Manage content', 'channels/lineup': 'Channel numbers', 'channels/epg': 'EPG matching'
};
/** The address part for a page (and, in Channels and Providers, its panel). */
SettingsPage.pathFor = (tab, panel) => {
    if (tab === 'channels') return `channels/${panel}`;
    return panel === 'backuplinks' ? 'providers/backup-links' : tab;
};

window.SettingsPage = SettingsPage;
