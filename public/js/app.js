/**
 * PigTV Application Entry Point
 */

class App {
    constructor() {
        this.currentPage = 'live';
        this.pages = {};
        this.currentUser = null;

        // Initialize components
        this.player = new VideoPlayer();
        this.channelList = new ChannelList();
        this.sourceManager = new SourceManager();
        this.epgGuide = new EpgGuide();
        // #57 (D-66): Search, from the magnifier in the top bar of every page.
        this.search = new SearchPanel(this);

        // Initialize page controllers
        this.pages.live = new LivePage(this);
        this.pages.guide = new GuidePage(this);
        this.pages.sports = new SportsPage(this);
        this.pages.recordings = new RecordingsPage(this);
        this.pages.settings = new SettingsPage(this);
        this.pages.status = new StatusPage(this);

        this.init();
    }

    async init() {
        // Check authentication first
        await this.checkAuth();
        if (!this.currentUser) return;
        if (this.currentUser.role === 'admin') {
            this.showProviderReminders();
        }

        // Mobile menu toggle
        const mobileMenuToggle = document.getElementById('mobile-menu-toggle');
        const navbarMenu = document.getElementById('navbar-menu');

        if (mobileMenuToggle && navbarMenu) this.wireMobileMenu(mobileMenuToggle, navbarMenu);

        // Channel drawer toggle (mobile)
        const channelToggleBtn = document.getElementById('channel-toggle-btn');
        const channelSidebar = document.getElementById('channel-sidebar');
        const channelOverlay = document.getElementById('channel-sidebar-overlay');

        if (channelToggleBtn && channelSidebar && channelOverlay) {
            const toggleChannelDrawer = () => {
                channelSidebar.classList.toggle('active');
                channelOverlay.classList.toggle('active');
            };

            channelToggleBtn.addEventListener('click', toggleChannelDrawer);
            channelOverlay.addEventListener('click', toggleChannelDrawer);

            // Close drawer when a channel is selected
            channelSidebar.addEventListener('click', (e) => {
                // #276 (C2): shut in the tap itself. The channel's own handler is on the item, below this one, so it
                // has already run by the time the click reaches the sidebar; nothing waits on a timer.
                if (e.target.closest('.channel-item')) {
                    channelSidebar.classList.remove('active');
                    channelOverlay.classList.remove('active');
                }
            });
        }

        // Desktop sidebar collapse toggle
        const sidebarCollapseBtn = document.getElementById('sidebar-collapse-btn');
        const sidebarExpandBtn = document.getElementById('sidebar-expand-btn');
        const homeLayout = document.querySelector('.home-layout');

        const toggleSidebarCollapse = () => {
            channelSidebar?.classList.toggle('collapsed');
            homeLayout?.classList.toggle('sidebar-collapsed');

            // Persist preference
            const isCollapsed = channelSidebar?.classList.contains('collapsed');
            localStorage.setItem('sidebarCollapsed', isCollapsed ? 'true' : 'false');
        };

        sidebarCollapseBtn?.addEventListener('click', toggleSidebarCollapse);
        sidebarExpandBtn?.addEventListener('click', toggleSidebarCollapse);

        // Restore sidebar state from localStorage
        if (localStorage.getItem('sidebarCollapsed') === 'true') {
            channelSidebar?.classList.add('collapsed');
            homeLayout?.classList.add('sidebar-collapsed');
        }

        // Navigation handling
        document.querySelectorAll('.nav-link').forEach(link => {
            link.addEventListener('click', (e) => {
                e.preventDefault();
                this.navigateTo(link.dataset.page);
            });
        });

        // #57 (D-66): the magnifier opens Search on any page; so does "/" when nothing is being typed into.
        const searchBtn = document.getElementById('nav-search');
        if (searchBtn) searchBtn.addEventListener('click', () => this.search.open(searchBtn));
        document.addEventListener('keydown', (e) => {
            if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
            const t = e.target;
            if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || (t.closest && t.closest('dialog')))) return;
            e.preventDefault();
            this.search.open(searchBtn);
        });

        // Toggle groups button
        document.getElementById('toggle-groups').addEventListener('click', () => {
            this.channelList.toggleAllGroups();
        });

        // Search clear buttons (global handler for all)
        document.querySelectorAll('.search-clear').forEach(btn => {
            btn.addEventListener('click', () => {
                const wrapper = btn.closest('.search-wrapper');
                const input = wrapper?.querySelector('.search-input');
                if (input) {
                    input.value = '';
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.focus();
                }
            });
        });

        // Keyboard (review F4): an element marked data-key-activate (role="button",
        // tabindex="0") acts on Enter and Space like a native button, through its
        // existing click handler. Only when it is itself the target, so a button
        // inside it (a favourite star) keeps its own keys.
        document.addEventListener('keydown', (e) => this.activateFromKeyboard(e));

        // Handle browser back/forward buttons
        window.addEventListener('popstate', (e) => {
            // A state-less entry (the first one, or a hand-typed hash) is read from the hash like a start-up.
            // An entry naming a page that no longer exists ({page:'home'}, written before 0535) goes to Live TV (navigateTo).
            const route = e.state?.page ? { page: e.state.page, sub: e.state.sub } : this.parseHash(window.location.hash.slice(1));
            this.navigateTo(route.page, 'none', route.sub); // the browser already moved through history
        });

        // The guide is loaded when Live TV or the Guide first needs it (review F7), not here:
        // Recordings and Settings show no guide data.

        // Navigate to the page from the URL hash, or Live TV (also for an old #home link); the entry is
        // replaced, so Back does not return to the old hash. The splash goes as soon as that page is shown.
        const route = this.parseHash(window.location.hash.slice(1)); // Remove #
        this.navigateTo(route.page, 'replace', route.sub);
        this.hideSplash();

        // Keep an eye on in-progress recordings so the user knows why live
        // playback might misbehave while one is running.
        this.startRecordingWatch();

        // Theme is applied before this in the page head to avoid a flash;
        // this only wires up the response to a system theme change.
        Theme.watchSystem();

        console.log('PigTV initialized');
    }

    /** The page a start-up hash names; Live TV for none, an unknown one or the retired #home. */
    initialPage(hash) {
        return this.parseHash(hash).page;
    }

    /**
     * #276 (C14): "settings/channels/lineup" is the page "settings" and, for a page that has places inside it, the
     * place "channels/lineup" ("sub"). Unknown pages, and #home, are Live TV.
     */
    parseHash(hash) {
        const [first, ...rest] = String(hash || '').split('/');
        if (!first || !Object.prototype.hasOwnProperty.call(this.pages, first)) return { page: 'live', sub: undefined };
        return { page: first, sub: rest.join('/') || undefined };
    }

    /** "Settings · Recording · PigTV": what the browser tab, history and bookmarks call this place. */
    titleFor(pageName, sub) {
        const names = { live: 'Live TV', guide: 'TV Guide', sports: 'Sport', recordings: 'Recordings', status: 'Status', settings: 'Settings' };
        const inner = (this.pages[pageName] && this.pages[pageName].titleParts && this.pages[pageName].titleParts(sub)) || [];
        return [names[pageName] || 'PigTV', ...inner, 'PigTV'].join(' \u00b7 ');
    }

    /**
     * A place inside the current page (a Settings tab) became the one shown: the address follows, as a new history entry
     * (Back returns to the tab before), or `historyMode` 'replace'. Nothing happens if the address already says so.
     */
    setLocation(pageName, sub, historyMode = 'push') {
        const hash = sub ? `${pageName}/${sub}` : pageName;
        document.title = this.titleFor(pageName, sub);
        if (typeof window !== 'undefined' && window.location && window.location.hash === `#${hash}`) return;
        const state = { page: pageName, sub };
        if (historyMode === 'replace') history.replaceState(state, '', `#${hash}`);
        else if (historyMode === 'push') history.pushState(state, '', `#${hash}`);
    }

    /** Remove the brand splash (#app-splash, in index.html). Safe to call twice. */
    hideSplash() {
        document.getElementById('app-splash')?.remove();
    }

    startRecordingWatch() {
        // #239 (0485): the banner is one subscriber of the shared feed (RecordingsFeed: one request per 30 s for every
        // page, none while the tab is hidden, at once on return; #129).
        if (!this.recordingsFeed) this.recordingsFeed = new RecordingsFeed();
        if (!this._bannerUnsubscribe) {
            this._bannerUnsubscribe = this.recordingsFeed.subscribe((rows, err) => this.updateRecordingBanner(rows, err));
        }
    }

    updateRecordingBanner(activeRecordings = [], err = null) {
        const banner = document.getElementById('recording-conflict-banner');
        const text = document.getElementById('recording-banner-text');
        if (!banner || !text) return;
        if (err) {
            // Never let this break the page - just hide the banner.
            banner.style.display = 'none';
            return;
        }

        if (!Array.isArray(activeRecordings) || activeRecordings.length === 0) {
            banner.style.display = 'none';
            return;
        }

        const first = activeRecordings[0];
        const until = new Date(first.program_end + ((first.post_buffer_min || 0) * 60000));
        const untilStr = UI.time(until);
        const extra = activeRecordings.length > 1 ? ` (+${activeRecordings.length - 1} more)` : '';

        // Bug 9 (0226): a recording on a shared provider connection (Wave 5) leaves room for watching,
        // so the one-stream warning is only for recordings that hold a connection of their own.
        const warn = activeRecordings.some(r => !r.ingestKey)
            ? ` Live playback may fail while this runs if your provider allows only one stream.` : '';
        text.textContent = this.currentPage === 'sports'
            ? `Recording in progress until ${untilStr}${extra}.${warn}`
            : `Recording "${first.title}" on ${first.channel_name || 'an unknown channel'} until ${untilStr}${extra}.${warn}`;
        banner.style.display = 'flex';
    }

    async showProviderReminders() {
        const banner = document.getElementById('provider-reminder-banner');
        const text = document.getElementById('provider-reminder-text');
        const closeBtn = document.getElementById('provider-reminder-close');
        if (!banner || !text || !closeBtn) return;
        const R = window.ProviderReminders;
        banner.style.display = 'none';
        if (R.dismissedToday(localStorage)) return;
        try {
            const reminders = await API.sources.reminders();
            if (!Array.isArray(reminders) || reminders.length === 0) return;
            text.innerHTML = R.lines(reminders).map(l => `<div>${UI.escape(l)}</div>`).join('');
            // Assigned, not added: a second sign-in must not stack listeners.
            closeBtn.onclick = (e) => {
                e.preventDefault();
                R.dismiss(localStorage);
                banner.style.display = 'none';
            };
            banner.style.display = 'flex';
        } catch (err) {
            console.warn('Could not fetch provider reminders:', err.message);
        }
    }

    async checkAuth() {
        const token = localStorage.getItem('authToken');

        if (!token) {
            // No token, redirect to login (replace to avoid back button issues)
            window.location.replace('/login.html');
            return;
        }

        this.currentUser = await this.signedInUser();
        if (!this.currentUser) {
            localStorage.removeItem('authToken');
            window.location.replace('/login.html');
            return;
        }

        // Hide settings for viewers; the Status page is for admins only
        if (this.currentUser.role === 'viewer') {
            const settingsLink = document.querySelector('.nav-link[data-page="settings"]');
            if (settingsLink) {
                settingsLink.style.display = 'none';
            }
        }
        if (this.currentUser.role === 'admin') {
            document.querySelectorAll('.nav-link.admin-only').forEach(link => { link.style.display = ''; });
        }

        // Add logout button to navbar
        this.addLogoutButton();
    }

    /**
     * Who this browser is signed in as, or null when the server says the sign-in is no good: 401, or PigTV's own 404 (the
     * user is gone). No answer, an error, or a page from a proxy in front of the server (some answer 404 or 403
     * themselves while it restarts or is updated) says nothing about the sign-in: it is kept, the splash says so, and
     * the server is asked again until it answers. After a few tries the splash offers signing in again, for a server
     * that never gives a usable answer.
     */
    async signedInUser() {
        for (let tries = 1; ; tries++) {
            try {
                // A request that hangs counts as no answer (a browser without AbortSignal.timeout waits as long as it does)
                const response = await API.authFetch('/api/auth/me', { signal: window.AbortSignal?.timeout?.(App.SIGN_IN_WAIT_MS) });
                if (response.ok) return await response.json();
                if (response.status === 401) return null;
                if (response.status === 404 && (await response.json().catch(() => null))?.error === 'User not found') return null;
                console.warn(`The sign-in check answered ${response.status}; asking again`);
            } catch (err) {
                console.warn('The sign-in check got no answer; asking again:', err.message);
            }
            if (tries === 1) App.showNoAnswer();
            if (tries === App.SIGN_IN_OFFER_AFTER) App.offerSignIn();
            await new Promise(resolve => setTimeout(resolve, App.SIGN_IN_RETRY_MS));
        }
    }

    addLogoutButton() {
        const navbar = document.querySelector('.navbar-menu');
        if (!navbar || document.getElementById('logout-btn')) return;

        const logoutLink = document.createElement('a');
        logoutLink.href = '#';
        logoutLink.className = 'nav-link';
        logoutLink.id = 'logout-btn';
        logoutLink.setAttribute('aria-label', 'Sign out');
        logoutLink.title = 'Sign out';
        logoutLink.innerHTML = `
            <span class="nav-icon"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon">
                <path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z"/>
            </svg></span>
            <span>Sign out</span>
        `;

        logoutLink.addEventListener('click', (e) => {
            e.preventDefault();
            this.signOut();
        });

        navbar.appendChild(logoutLink);
    }

    /**
     * Sign out. #276 review: a change still waiting for its Undo notice (a delete, a cancel, a rule stopped) is sent
     * first, while the sign-in still works, and waited for (at most 5 s, then only until it has been sent); after
     * sign-out it would be refused.
     *
     * #130: whatever fails on the way (no server, no answer, an error), this browser forgets the sign-in and goes to
     * the sign-in page. Nothing is said: the server keeps nothing for a web sign-in (POST /api/auth/logout only
     * answers), so a logout it never heard changes nothing for the person.
     */
    async signOut() {
        try {
            // At most 5 s for the answers; past that, only until the requests (keepalive) have been sent, and logged.
            if (typeof UI !== 'undefined' && UI.flushPending) await UI.flushPending(5000).catch(() => {});
            // #320: the stream is given back while the sign-in still works; after the token goes the request would be refused.
            if (this.player && this.player.handlePageHide) this.player.handlePageHide();
        } catch (err) {
            console.error('Sign-out: what was waiting could not be sent:', err);
        }
        const token = localStorage.getItem('authToken');
        if (token) {
            // At most 3 s for the server's answer, so a server that does not answer cannot hold the person here.
            let timer = null;
            const gaveUp = new Promise(resolve => { timer = setTimeout(resolve, 3000); });
            try {
                await Promise.race([API.authFetch('/api/auth/logout', { method: 'POST' }), gaveUp]);
            } catch (err) {
                console.warn('Sign-out: the server was not told (nothing depends on it):', err);
            } finally {
                clearTimeout(timer);
            }
        }
        localStorage.removeItem('authToken');
        window.location.replace('/login.html');
    }

    /**
     * The phone menu (the button and #navbar-menu): the button opens and closes it; a link chosen, a click outside,
     * Escape (focus back on the button) and Tab out of it (#276 review) close it.
     */
    wireMobileMenu(toggle, menu) {
        const isOpen = () => menu.classList.contains('active');
        const close = () => {
            toggle.classList.remove('active');
            menu.classList.remove('active');
            toggle.setAttribute('aria-expanded', 'false');
        };
        toggle.addEventListener('click', () => {
            toggle.classList.toggle('active');
            menu.classList.toggle('active');
            toggle.setAttribute('aria-expanded', String(isOpen()));
        });
        menu.querySelectorAll('.nav-link').forEach(link => link.addEventListener('click', close));
        document.addEventListener('click', (e) => { if (!e.target.closest || !e.target.closest('.navbar')) close(); });
        const inside = (el) => !!el && (menu.contains(el) || toggle.contains(el));
        const onKey = (e) => {
            if (e.key !== 'Escape' || !isOpen()) return;
            e.preventDefault();
            close();
            toggle.focus();
        };
        toggle.addEventListener('keydown', onKey);
        menu.addEventListener('keydown', onKey);
        // Focus leaving the button and the menu (Tab past the last link, Shift+Tab before the button) closes it.
        const onFocusOut = (e) => { if (isOpen() && !inside(e.relatedTarget)) close(); };
        toggle.addEventListener('focusout', onFocusOut);
        menu.addEventListener('focusout', onFocusOut);
    }

    /** Enter or Space on a [data-key-activate] element clicks it (see init). */
    activateFromKeyboard(e) {
        if (e.key !== 'Enter' && e.key !== ' ') return false;
        const el = e.target;
        if (!el || !el.hasAttribute || !el.hasAttribute('data-key-activate')) return false;
        e.preventDefault();
        el.click();
        return true;
    }

    /**
     * Show a page. `historyMode` says what happens to the browser's history:
     * 'push' (a click: a new entry), 'replace' (start-up, a redirect: rewrite this
     * entry), 'none' (Back/Forward: the browser has already moved, so writing an
     * entry here would cut off the forward history it is traversing).
     */
    navigateTo(pageName, historyMode = 'push', sub) {
        // #276 review: a page that does not exist (an old {page:'home'} history entry, a typo) is Live TV, in place.
        if (!Object.prototype.hasOwnProperty.call(this.pages, pageName)) {
            pageName = 'live';
            historyMode = 'replace';
            sub = undefined;
        }
        if ((pageName === 'settings' || pageName === 'status') && this.currentUser?.role !== 'admin') {
            pageName = 'live';
            historyMode = 'replace';
            sub = undefined;
        }
        const controller = this.pages[pageName];
        if (!controller?.openPath) sub = undefined; // only a page with places inside it (Settings) has a sub-address
        // Already on this page: a place inside it (a Settings tab named by Back or a link) is still opened.
        if (this.currentPage === pageName && historyMode !== 'replace') {
            // #323: Sport's places (#sports, #sports/Football) include its front page: Back and the nav link reach it too.
            if (controller?.opensRoot) { controller.openPath(sub, historyMode); return; }
            if (sub !== undefined && controller?.openPath) controller.openPath(sub);
            return;
        }
        // Back on a page that has places in it (Settings): the one it was left on.
        if (sub === undefined && controller?.currentPath) sub = controller.currentPath();
        // The shared banner may still contain raw guide/result prose from the previous page.
        // Mask it before Sport becomes visible, including before preferences are known.
        if (pageName === 'sports') {
            const bannerText = document.getElementById('recording-banner-text');
            if (bannerText) bannerText.textContent = 'Recording in progress.';
        }

        const hash = sub ? `${pageName}/${sub}` : pageName;
        if (historyMode === 'replace') {
            history.replaceState({ page: pageName, sub }, '', `#${hash}`);
        } else if (historyMode === 'push') {
            history.pushState({ page: pageName, sub }, '', `#${hash}`);
        }
        document.title = this.titleFor(pageName, sub);

        // Update nav
        document.querySelectorAll('.nav-link').forEach(link => {
            link.classList.toggle('active', link.dataset.page === pageName);
            if (link.dataset.page === pageName) link.setAttribute('aria-current', 'page');
            else link.removeAttribute('aria-current');
        });

        // Update pages
        document.querySelectorAll('.page').forEach(page => {
            page.classList.toggle('active', page.id === `page-${pageName}`);
        });

        // Notify page controllers
        if (this.pages[this.currentPage]?.hide) {
            this.pages[this.currentPage].hide();
        }

        this.currentPage = pageName;

        // The page's own show() (it may load things): handed back, so a caller that needs the page ready can wait for it.
        if (this.pages[pageName]?.show) {
            return this.pages[pageName].show(sub);
        }
    }
}

/**
 * Every script the app cannot start without, and something only that script defines. A file that did not arrive (a dropped
 * connection, or an update of the server while the page was loading) would otherwise leave the splash up for good.
 * A new script gets its line here (test/web-parts.test.js). If it is app.js itself that is missing, its tag in index.html says so.
 */
App.FILES = {
    'icons.js': () => Icons,
    'api.js': () => API,
    'ui.js': () => UI,
    'favouriteStore.js': () => FavouriteStore,
    'components/VideoPlayer.js': () => VideoPlayer,
    'components/player/Session.js': () => VideoPlayer.prototype.resolvePlayback,
    'components/player/Recovery.js': () => VideoPlayer.prototype.recoverPlayback,
    'components/player/Report.js': () => VideoPlayer.prototype.armStartWatch,
    'components/player/Controls.js': () => VideoPlayer.prototype.initCustomControls,
    'components/player/Tracks.js': () => VideoPlayer.prototype.updateCaptionsTracks,
    'components/player/Actions.js': () => VideoPlayer.prototype.initPlayerActions,
    'components/player/NowPlaying.js': () => VideoPlayer.prototype.initNowPlayingBar,
    'components/FirstRun.js': () => FirstRun,
    'components/ChannelList.js': () => ChannelList,
    'components/channels/Favourites.js': () => ChannelList.prototype.loadFavorites,
    'components/channels/ContextMenu.js': () => ChannelList.prototype.showContextMenu,
    'components/channels/LiveGames.js': () => ChannelList.prototype.startGames,
    'components/SourceManager.js': () => SourceManager,
    'components/EpgGuide.js': () => EpgGuide,
    'components/guide/Search.js': () => EpgGuide.prototype.searchProgrammes,
    'components/guide/Recording.js': () => EpgGuide.prototype.syncRecordingMarks,
    'components/guide/ProgrammeMenu.js': () => EpgGuide.prototype.showProgramDetails,
    'components/SearchPanel.js': () => SearchPanel,
    'pages/LivePage.js': () => LivePage,
    'pages/Guide.js': () => GuidePage,
    'pages/SportView.js': () => SportView,
    'pages/sport/ChannelView.js': () => SportView.channelGroups,
    'pages/sport/CardView.js': () => SportView.resolveHero,
    'pages/sport/SkeletonView.js': () => SportView.shapeOf,
    'pages/sport/HomeView.js': () => SportView.frontDesktop,
    'pages/sport/SportPageView.js': () => SportView.sportGames,
    'pages/sport/FixtureView.js': () => SportView.fixtureDetail,
    'pages/sport/F1View.js': () => SportView.countdown,
    'pages/sport/CricketView.js': () => SportView.scoreboard,
    'pages/sport/EventsView.js': () => SportView.golfHtml,
    'pages/sport/LeaguePageView.js': () => SportView.pageModel,
    'pages/SportsPage.js': () => SportsPage,
    'pages/sport/LeaguePages.js': () => SportsPage.prototype.loadLeague,
    'pages/sport/Watch.js': () => SportsPage.prototype.watch,
    'pages/sport/GameMenu.js': () => SportsPage.prototype.openMenu,
    'pages/sport/RecordState.js': () => SportsPage.prototype.record,
    'pages/sport/RecordWindow.js': () => SportsPage.prototype.makeWindow,
    'pages/RecordingsPage.js': () => RecordingsPage,
    'pages/recordings/Recorded.js': () => RecordingsPage.prototype.drawRecorded,
    'pages/recordings/ComingUp.js': () => RecordingsPage.prototype.drawComingUp,
    'pages/recordings/Rules.js': () => RecordingsPage.prototype.drawRules,
    'pages/recordings/Undo.js': () => RecordingsPage.prototype.defer,
    'pages/recordings/Player.js': () => RecordingsPage.prototype.startPlayback,
    'pages/ProvidersSettings.js': () => ProvidersSettings,
    'pages/BackupLinksSettings.js': () => BackupLinksSettings,
    'pages/SportSettings.js': () => SportFollowSettings,
    'pages/Settings.js': () => SettingsPage,
    'pages/settings/Player.js': () => PlayerSettings,
    'pages/settings/Transcoding.js': () => TranscodingSettings,
    'pages/settings/Hardware.js': () => HardwareSettings,
    'pages/settings/Lineup.js': () => LineupSettings,
    'pages/settings/EpgMatching.js': () => EpgMatchingSettings,
    'pages/settings/SportPreview.js': () => SportPreviewSettings,
    'pages/settings/Recording.js': () => RecordingSettings,
    'pages/settings/Appearance.js': () => AppearanceSettings,
    'pages/settings/Devices.js': () => DeviceSettings,
    'pages/settings/Users.js': () => UserSettings,
    'pages/settings/ImportExclusions.js': () => ImportExclusionSettings,
    'pages/StatusPage.js': () => StatusPage,
    'providerReminders.js': () => ProviderReminders,
    'recordingsFeed.js': () => RecordingsFeed
};
/** The sign-in check: how long one try may take, how long until the next, and after how many the splash offers signing in. */
App.SIGN_IN_WAIT_MS = 10000;
App.SIGN_IN_RETRY_MS = 3000;
App.SIGN_IN_OFFER_AFTER = 3;
/** On the splash: the server gave no usable answer yet. */
App.showNoAnswer = () => {
    const text = document.querySelector('#app-splash .splash-text');
    if (text) text.textContent = 'PigTV’s server isn’t answering. Trying again…';
};
/** Below that: the way out. The sign-in is forgotten only when it is pressed. */
App.offerSignIn = () => {
    const text = document.querySelector('#app-splash .splash-text');
    if (!text) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary';
    button.textContent = 'Sign in again';
    button.addEventListener('click', () => {
        localStorage.removeItem('authToken');
        window.location.replace('/login.html');
    });
    const line = document.createElement('p');
    line.appendChild(button);
    text.appendChild(line);
};

App.filesNotLoaded = () => Object.keys(App.FILES).filter(file => {
    try { return !App.FILES[file](); } catch { return true; }
});
/** In place of the splash's "Loading": what happened, and a way out. Uses nothing from the other files, which may be the missing ones. */
App.showNotLoaded = (files) => {
    console.error('PigTV did not load fully. Missing:', files.join(', '));
    const text = document.querySelector('#app-splash .splash-text');
    if (!text) return;
    text.textContent = 'PigTV didn’t load fully.';
    const which = document.createElement('p');
    which.textContent = `Missing: ${files[0]}${files.length > 1 ? ` and ${files.length - 1} more` : ''}`;
    text.appendChild(which);
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'btn btn-primary';
    reload.textContent = 'Reload';
    reload.addEventListener('click', () => window.location.reload());
    const line = document.createElement('p');
    line.appendChild(reload);
    text.appendChild(line);
};

// Start app when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    const missing = App.filesNotLoaded();
    if (missing.length) { App.showNotLoaded(missing); return; }
    window.app = new App();

    // The badge says which build is running ("v3.7.0 · build 0048"), as the server words it.
    fetch('/api/version')
        .then(res => res.json())
        .then(data => {
            const badge = document.getElementById('version-badge');
            if (badge && data.display) badge.textContent = data.display;
        })
        .catch(() => { });
});
