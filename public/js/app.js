/**
 * PigTV Application Entry Point
 */

class App {
    constructor() {
        this.currentPage = null;
        this.pages = {};
        this.currentUser = null;

        // Initialize components
        this.player = new VideoPlayer();
        this.channelList = new ChannelList();
        this.sourceManager = new SourceManager();
        this.epgGuide = new EpgGuide();

        // Initialize page controllers
        this.pages.live = new LivePage(this);
        this.pages.guide = new GuidePage(this);
        this.pages.sports = new SportsPage(this);
        this.pages.recordings = new RecordingsPage(this);
        this.pages.search = new SearchPage(this); // #57 (D-66): from the magnifier in the top bar of every page
        this.status = new StatusPage(this); // a page of Settings
        this.pages.settings = App.panelsNotLoaded().length ? App.settingsNotLoaded() : new SettingsPage(this);

        this.init();
    }

    async init() {
        // Check authentication first
        await this.checkAuth();
        if (!this.currentUser) return;
        if (this.currentUser.role === 'admin') {
            this.showProviderReminders();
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
        if (searchBtn) searchBtn.addEventListener('click', () => this.pages.search.open());
        document.addEventListener('keydown', (e) => {
            if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || this.currentPage === 'live') return;
            const recording = this.pages.recordings?._playerOverlay;
            if (recording && !recording.hidden) return; // not over a recording being watched (#564); floating, it is hidden
            const t = e.target;
            if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || (t.closest && t.closest('dialog')))) return;
            e.preventDefault();
            this.pages.search.open();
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
            this.closePopUps();
            if (this.pages.recordings?.steppedBack?.(e.state)) return;
            // A state-less entry (the first one, or a hand-typed hash) is read from the hash like a start-up.
            // An entry naming a page that no longer exists ({page:'home'}, written before 0535) goes to Sport (navigateTo).
            const route = e.state?.page ? { page: e.state.page, sub: e.state.sub } : this.parseHash(window.location.hash.slice(1));
            this.navigateTo(route.page, 'none', route.sub); // the browser already moved through history
        });

        // The guide is loaded when the player or the Guide first needs it (review F7), not here:
        // Recordings and Settings show no guide data.

        // Navigate to the page from the URL hash, or Sport (also for an old #live or #home link); the entry is
        // replaced, so Back does not return to the old hash. The splash goes as soon as that page is shown.
        const route = this.parseHash(window.location.hash.slice(1)); // Remove #
        this.pages.recordings?.dropStep?.(); // reloaded with a recording open: its history entry goes
        this.navigateTo(route.page, 'replace', route.sub);
        this.hideSplash();
        this.player.offerAfterReload();
        if (!window.location.hash || window.location.hash === '#sports') this.openSetup();

        // Keep an eye on in-progress recordings so the user knows why live
        // playback might misbehave while one is running.
        this.startRecordingWatch();

        // Theme is applied before this in the page head to avoid a flash;
        // this only wires up the response to a system theme change.
        Theme.watchSystem();

        console.log('PigTV initialized');
    }

    /**
     * #276 (C14): "settings/channels/lineup" is the page "settings" and, for a page that has places inside it, the
     * place "channels/lineup" ("sub"). Unknown pages, #home and #live (the player, which opens on a channel) are Sport; #status is a page of Settings.
     */
    parseHash(hash) {
        const [first, ...rest] = String(hash || '').split('/');
        if (first === 'status') return { page: 'settings', sub: 'status' };
        if (!first || first === 'live' || !Object.prototype.hasOwnProperty.call(this.pages, first)) return { page: 'sports', sub: undefined };
        return { page: first, sub: rest.join('/') || undefined };
    }

    /** "Settings · Recording · PigTV": what the browser tab, history and bookmarks call this place. */
    titleFor(pageName, sub) {
        const names = { live: 'Player', guide: 'TV Guide', sports: 'Sport', recordings: 'Recordings', search: 'Search', settings: 'Settings' };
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

    /**
     * Sign out. #276 review: a change still waiting for its Undo notice (a delete, a cancel, a rule stopped) is sent
     * first, while the sign-in still works, and waited for (at most 5 s, then only until it has been sent); after
     * sign-out it would be refused.
     *
     * #130: whatever fails on the way (no server, no answer, an error), this browser forgets the sign-in and goes to
     * the sign-in page. Nothing is said: the server ends the sign-in when it hears of it (#654), and one it never heard
     * of ends by itself after 7 days, with nobody holding its token any more.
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
                await Promise.race([API.authFetch('/api/auth/logout', { method: 'POST', keepalive: true }), gaveUp]);
            } catch (err) {
                console.warn('Sign-out: the server was not told:', err);
            } finally {
                clearTimeout(timer);
            }
        }
        localStorage.removeItem('authToken');
        try { sessionStorage.removeItem('pigtv_was_watching'); } catch { /* nothing kept */ }
        window.location.replace('/login.html');
    }

    /** Enter or Space on a [data-key-activate] element clicks it (see init), once however long it is held. */
    activateFromKeyboard(e) {
        if (e.key !== 'Enter' && e.key !== ' ') return false;
        const el = e.target;
        // Held down, it presses a button once: a card or a row would set and cancel its recording over and over. Not − and +.
        if (e.repeat && el?.closest?.('button, [data-key-activate]') && !el.closest('[data-act="r-step"]')) { e.preventDefault(); return true; }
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
    /** The browser's Back and Forward leave no pop-up of the page before over the one shown (#576; Search's team window, #574). */
    closePopUps() {
        document.querySelectorAll('dialog.popup[open], dialog.sport-sheet[open]').forEach((d) => d.close());
    }

    navigateTo(pageName, historyMode = 'push', sub) {
        if (pageName === 'status') { pageName = 'settings'; sub = 'status'; } // an old history entry
        // #276 review: a page that does not exist (an old {page:'home'} history entry, a typo) is Sport, in place;
        // so is the player with nothing to play (Forward onto a channel that was closed).
        if (!Object.prototype.hasOwnProperty.call(this.pages, pageName)
            || (pageName === 'live' && historyMode !== 'push' && !this.player?._playing && !this.player?._reconnecting)) {
            pageName = 'sports';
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
        // The player fills the window; closing it goes back to the entry it was opened over
        if (pageName === 'live') this.playerOpenedOver = historyMode !== 'replace';
        document.body?.classList?.toggle('is-player', pageName === 'live');

        const back = pageName !== 'live' && this.currentPage === 'live' ? this._playerFocus : null;
        this._playerFocus = pageName === 'live' && this.currentPage !== 'live' ? this.focusedPlace() : null;

        // Update nav
        document.querySelectorAll('.nav-link').forEach(link => {
            link.classList.toggle('active', link.dataset.page === pageName);
            if (link.dataset.page === pageName) link.setAttribute('aria-current', 'page');
            else link.removeAttribute('aria-current');
        });
        const magnifier = document.getElementById('nav-search');
        if (pageName === 'search') magnifier?.setAttribute('aria-current', 'page');
        else magnifier?.removeAttribute('aria-current');

        // Update pages
        document.querySelectorAll('.page').forEach(page => {
            page.classList.toggle('active', page.id === `page-${pageName}`);
        });

        this._goingBack = false;
        // Notify page controllers
        this.pages.recordings?.leavePlay?.(); // Sport and Search play recordings too
        if (this.pages[this.currentPage]?.hide) {
            this.pages[this.currentPage].hide();
        }

        this.currentPage = pageName;
        document.title = this.titleFor(pageName, sub); // after the old page: a channel that stops names its own

        // The page's own show() (it may load things): handed back, so a caller that needs the page ready can wait for it.
        const shown = this.pages[pageName]?.show?.(sub);
        back?.(); // what opened the player has the focus again
        return shown;
    }

    /** Where the focus is on the page shown, as a function that puts it back: pages draw themselves again on coming back. */
    focusedPlace() {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const cell = this.currentPage === 'guide' && this.epgGuide?.focusIdentity?.(el), key = el.getAttribute?.('data-key');
        return () => {
            if (cell) this.epgGuide.restoreFocus(cell);
            else if (el.isConnected !== false) el.focus?.({ preventScroll: true });
            else if (key) [...document.querySelectorAll('[data-key]')].find(n => n.getAttribute('data-key') === key)?.focus?.({ preventScroll: true });
        };
    }

    /**
     * Open the player for a channel about to be chosen, with the channels loaded. False when it was closed, or opened for
     * another, on the way: nothing may start then, with nothing on the screen to stop it. `load`: another way to load them.
     * When they can't be loaded it throws, back on the page before.
     */
    async openPlayer(load = () => this.channelList.channels.length || this.channelList.loadChannels()) {
        const ask = this._playerAsk = (this._playerAsk || 0) + 1;
        const wanted = () => ask === this._playerAsk && this.currentPage === 'live';
        await this.navigateTo('live');
        try {
            await load();
            if (this.channelList.loadFailed && !this.channelList.channels.length) throw new Error('The channels could not be loaded');
        } catch (err) {
            if (!wanted()) return false;
            this.leavePlayer();
            throw err;
        }
        return wanted();
    }

    /** The player was closed, or its picture floats: back to the page it was opened over. */
    leavePlayer() {
        if (this.currentPage !== 'live' || this._goingBack) return;
        this._playerAsk = (this._playerAsk || 0) + 1; // Back comes a moment later
        // Back is on its way until it arrives: a double click on Close goes back once (#564)
        if (this.playerOpenedOver) { this._goingBack = true; history.back(); }
        else this.navigateTo('sports', 'replace');
    }

    /** A new server: an admin with no provider yet starts on the setup steps, at the top of Settings › Status. */
    async openSetup() {
        if (!FirstRun.isAdmin()) return;
        try {
            const providers = await API.sources.getAll();
            if (Array.isArray(providers) && !providers.length && this.currentPage === 'sports') this.navigateTo('settings', 'replace', 'status');
        } catch (err) {
            console.warn('The providers could not be read:', err.message);
        }
    }
}

/**
 * Every script the app needs, and something only that script defines. A file that did not arrive (a dropped
 * connection, or an update of the server while the page was loading) would otherwise leave the splash up for good.
 * A new script gets its line here (test/web-parts.test.js). If it is app.js itself that is missing, its tag in index.html says so.
 */
App.FILES = {
    // #511: live TV needs hls.js, except where the browser plays HLS itself
    'vendor/hls-1.5.7.min.js': () => window.Hls || document.createElement('video').canPlayType('application/vnd.apple.mpegurl'),
    'icons.js': () => Icons,
    'api.js': () => API,
    'ui.js': () => UI,
    'components/PopUp.js': () => PopUp,
    'components/ExtraTime.js': () => ExtraTime,
    'components/GameCard.js': () => GameCard,
    'favouriteStore.js': () => FavouriteStore,
    'components/VideoPlayer.js': () => VideoPlayer,
    'components/player/Session.js': () => VideoPlayer.prototype.resolvePlayback,
    'components/player/Recovery.js': () => VideoPlayer.prototype.recoverPlayback,
    'components/player/Report.js': () => VideoPlayer.prototype.armStartWatch,
    'components/player/Controls.js': () => VideoPlayer.prototype.initCustomControls,
    'components/player/Tracks.js': () => VideoPlayer.prototype.updateCaptionsTracks,
    'components/player/Actions.js': () => VideoPlayer.prototype.initPlayerActions,
    'components/player/NowPlaying.js': () => VideoPlayer.prototype.initNowPlayingBar,
    'components/player/Card.js': () => VideoPlayer.prototype.initCard,
    'components/FirstRun.js': () => FirstRun,
    'components/ChannelList.js': () => ChannelList,
    'components/channels/Favourites.js': () => ChannelList.prototype.loadFavorites,
    'components/channels/LiveGames.js': () => ChannelList.prototype.startGames,
    'components/SourceManager.js': () => SourceManager,
    'components/EpgGuide.js': () => EpgGuide,
    'components/guide/Band.js': () => EpgGuide.prototype.drawBand,
    'components/guide/ChannelDay.js': () => EpgGuide.prototype.showChannelDay,
    'components/guide/Recording.js': () => EpgGuide.prototype.syncRecordingMarks,
    'components/guide/ProgrammeMenu.js': () => EpgGuide.prototype.showProgramDetails,
    'pages/LivePage.js': () => LivePage,
    'pages/Guide.js': () => GuidePage,
    'pages/SportView.js': () => SportView,
    'pages/sport/ChannelView.js': () => SportView.channelGroups,
    'pages/sport/HomeLists.js': () => SportView.homeCard,
    'pages/SportsPage.js': () => SportsPage,
    'pages/sport/HomePage.js': () => SportsPage.prototype.homeMarkup,
    'pages/sport/SportLists.js': () => SportsPage.prototype.openUpcoming,
    'pages/sport/Watch.js': () => SportsPage.prototype.watch,
    'pages/sport/RecordState.js': () => SportsPage.prototype.record,
    'pages/sport/RecordWindow.js': () => SportsPage.prototype.makeWindow,
    'pages/RecordingsPage.js': () => RecordingsPage,
    'pages/recordings/Groups.js': () => RecordingsPage.prototype.entries,
    'pages/recordings/Recorded.js': () => RecordingsPage.prototype.drawRecorded,
    'pages/recordings/ComingUp.js': () => RecordingsPage.prototype.drawComingUp,
    'pages/recordings/Rules.js': () => RecordingsPage.prototype.drawRules,
    'pages/recordings/Undo.js': () => RecordingsPage.prototype.defer,
    'pages/recordings/Player.js': () => RecordingsPage.prototype.startPlayback,
    'pages/recordings/Controls.js': () => RecordingControls,
    'pages/SearchPage.js': () => SearchPage,
    'pages/ProvidersSettings.js': () => ProvidersSettings,
    'pages/BackupLinksSettings.js': () => BackupLinksSettings,
    'pages/SportSettings.js': () => SportFollowSettings,
    'pages/Settings.js': () => SettingsPage,
    'pages/settings/Menu.js': () => SettingsMenu,
    'pages/settings/GuideCategories.js': () => GuideCategorySettings,
    'pages/settings/ProviderOptions.js': () => ProviderOptionSettings,
    'pages/settings/Playback.js': () => PlaybackSettings,
    'pages/settings/Hardware.js': () => HardwareSettings,
    'pages/settings/Lineup.js': () => LineupSettings,
    'pages/settings/EpgMatching.js': () => EpgMatchingSettings,
    'pages/settings/SportPreview.js': () => SportPreviewSettings,
    'pages/settings/Recording.js': () => RecordingSettings,
    'pages/settings/Appearance.js': () => AppearanceSettings,
    'pages/settings/Devices.js': () => DeviceSettings,
    'pages/settings/Users.js': () => UserSettings,
    'pages/settings/Notifications.js': () => NotificationSettings,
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
/** Settings' panels are the exception: with one missing, Settings says so and the rest of PigTV works. */
App.panelsNotLoaded = () => App.filesNotLoaded().filter(file => file.startsWith('pages/settings/'));
App.settingsNotLoaded = () => ({
    menu: { set() { } },
    show() {
        console.error('Settings did not load fully. Missing:', App.panelsNotLoaded().join(', '));
        UI.setState(document.getElementById('page-settings'), 'error', 'Settings didn’t load fully.', { label: 'Reload', run: () => window.location.reload() });
    }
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
    const panels = App.panelsNotLoaded(), missing = App.filesNotLoaded().filter(file => !panels.includes(file));
    if (missing.length) { App.showNotLoaded(missing); return; }
    window.app = new App();

    // Settings › About says which build is running ("v3.7.0 · build 0048"), as the server words it.
    fetch('/api/version')
        .then(res => res.json())
        .then(data => {
            const badge = document.getElementById('version-badge');
            if (badge && data.display) badge.textContent = data.display;
            if (data.version) window.app.pages.settings.menu.set('about', `Version ${data.version}`);
        })
        .catch(() => { });
});
