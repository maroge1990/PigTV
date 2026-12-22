/**
 * API Client - Frontend API wrapper for PigTV
 */

const API = {
    /**
     * Make API request. `{ keepalive: true }` sends it so that it outlives the page (the same sign-in header and JSON
     * body), for a change sent while the page is being left.
     */
    /** @returns {Promise<any>} */
    async request(method, endpoint, data = null, { keepalive = false } = {}) {
        const options = {
            method,
            headers: {
                'Content-Type': 'application/json'
            }
        };
        // #276: a request sent while the page goes away (a change waiting for its Undo notice) outlives the page.
        if (keepalive) options.keepalive = true;

        if (data) {
            options.body = JSON.stringify(data);
        }

        const response = await API.authFetch(`/api${endpoint}`, options);

        let result;
        const contentType = response.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
            result = await response.json();
        } else {
            const text = await response.text();
            result = { error: text || 'API request failed' };
        }

        if (!response.ok) {
            // If unauthorized, redirect to login
            if (response.status === 401) {
                localStorage.removeItem('authToken');
                window.location.href = '/login.html';
                throw new Error('Authentication required');
            }
            // #347 (C-M): a refusal's `code` and `scheduleId` (e.g. 409 `cancelling`) ride on the error
            throw Object.assign(new Error(result.error || `Server responded with ${response.status}`), { status: response.status,
                ...(typeof result.code === 'string' ? { code: result.code } : {}), ...(Number.isFinite(result.scheduleId) ? { scheduleId: result.scheduleId } : {}) });
        }

        return result;
    },

    /**
     * Append this browser's auth token to a same-origin stream URL.
     *
     * A <video src> and hls.js's XHR-based segment loader can't send an
     * Authorization header, so the server's stream endpoints
     * (/api/transcode, /api/proxy/stream) accept the token as
     * a query parameter instead - the same mechanism native clients use,
     * and the reason those URLs are already documented as bearer tokens
     * in their own right. Required: the server's stream auth is always on
     * (R01) and none of these URLs can carry a header. The server carries this token forward onto every
     * child playlist/segment URI on its own once it sees it on the
     * top-level request - the caller only needs to get it onto that one.
     */
    /** @returns {string} */
    withStreamToken(url) {
        if (!url) return url;
        const token = localStorage.getItem('authToken');
        if (!token) return url;
        const sep = url.includes('?') ? '&' : '?';
        return `${url}${sep}token=${encodeURIComponent(token)}`;
    },

    /**
     * #64: the one way the web app sends a signed-in request: fetch with this browser's sign-in header when it has
     * one, the caller's options (keepalive, signal, body) passed through untouched, and the Response returned as it
     * comes. API.request is built on it; the player's playback calls (which read the status themselves: 409, 499,
     * 401) and the app's sign-in check and sign-out use it directly. Every other request a page makes is one of the calls
     * below, by name: no page writes an address of its own (test/web-auth-fetch.test.js).
     */
    /** @returns {Promise<Response>} */
    authFetch(url, options = {}) {
        const token = localStorage.getItem('authToken');
        const headers = { ...(options.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
        return fetch(url, { ...options, headers });
    },

    // Sources
    sources: {
        /** @returns {Promise<Answer<'getSources'>>} */
        getAll: () => API.request('GET', '/sources'),
        /** @returns {Promise<Answer<'getSourcesById'>>} */
        getById: (id) => API.request('GET', `/sources/${id}`),
        /** @returns {Promise<Answer<'postSources'>>} */
        create: (data) => API.request('POST', '/sources', data),
        /** @returns {Promise<Answer<'putSources'>>} */
        update: (id, data) => API.request('PUT', `/sources/${id}`, data),
        /** @returns {Promise<Answer<'deleteSources'>>} */
        delete: (id) => API.request('DELETE', `/sources/${id}`),
        /** @returns {Promise<Answer<'postSourcesToggle'>>} */
        toggle: (id) => API.request('POST', `/sources/${id}/toggle`),
        /** @returns {Promise<Answer<'postSourcesTestById'>>} */
        test: (id) => API.request('POST', `/sources/${id}/test`),
        /** @returns {Promise<Answer<'postSourcesTest'>>} */
        testDetails: (details) => API.request('POST', '/sources/test', details), // #330: before a provider is saved
        /** @returns {Promise<Answer<'postSourcesSync'>>} */
        sync: (id, options) => API.request('POST', `/sources/${id}/sync`, options), // Manual sync (#42: { acceptSmaller })
        /** @returns {Promise<Answer<'getSourcesStatus'>>} */
        getStatus: () => API.request('GET', '/sources/status'), // Get all statuses
        /** @returns {Promise<Answer<'postSourcesEstimate'>>} */
        estimateByUrl: (url, type) => API.request('POST', '/sources/estimate', { url, type }), // Estimate by URL (before creation)
        /** @returns {Promise<Answer<'getSourcesCatalogue'>>} */
        catalogue: (id) => API.request('GET', `/sources/${id}/catalogue?type=live`), // Sources picker (0120)
        // Providers (0172; admin): settings, account info and a backup's channels for the manual pick
        /** @returns {Promise<Answer<'getSourcesProviders'>>} */
        providers: () => API.request('GET', '/sources/providers'),
        /** @returns {Promise<Answer<'getProvidersReminders'>>} */
        reminders: () => API.request('GET', '/providers/reminders'), // accounts about to end
        // R8 (pilot): live groups never imported
        /** @returns {Promise<Answer<'getSourcesImportExclusions'>>} */
        importExclusions: (id) => API.request('GET', `/sources/${id}/import-exclusions`),
        /** @returns {Promise<Answer<'putSourcesImportExclusions'>>} */
        setImportExclusions: (id, categoryIds) => API.request('PUT', `/sources/${id}/import-exclusions`, { categoryIds }),
        /** @returns {Promise<Answer<'putSourcesOrder'>>} */
        setOrder: (ids) => API.request('PUT', '/sources/order', { ids }), // 0182: the card order is the roles
        /** @returns {Promise<Answer<'getSourcesDisablePreview'>>} */
        disablePreview: (id) => API.request('GET', `/sources/${encodeURIComponent(id)}/disable-preview`),
        /** @returns {Promise<Answer<'getSourcesPromotionPreview'>>} */
        promotionPreview: (id) => API.request('GET', `/sources/${encodeURIComponent(id)}/promotion-preview`), // #15
        /** @returns {Promise<Answer<'getSourcesAccount'>>} */
        account: (id) => API.request('GET', `/sources/${id}/account`),
        /** @returns {Promise<Answer<'postSourcesAccountCheck'>>} */
        checkAccount: (id) => API.request('POST', `/sources/${id}/account/check`),
        /** @returns {Promise<Answer<'getSourcesBackupChannels'>>} */
        backupChannels: (id, search = '', limit = 50) =>
            API.request('GET', `/sources/${id}/backup-channels?search=${encodeURIComponent(search || '')}&limit=${limit}`),
    },

    // Backup links (0172; admin): the review page's calls (0171)
    links: {
        // filters: { status, backupSourceId, categoryId, search, unlinked }; empty ones are left out
        /** @returns {Promise<Answer<'getLinks'>>} */
        list: (filters = {}, offset = 0, limit = 100) => {
            const params = [`offset=${offset}`, `limit=${limit}`];
            if (filters.status) params.push(`status=${encodeURIComponent(filters.status)}`);
            if (filters.backupSourceId) params.push(`backupSourceId=${encodeURIComponent(filters.backupSourceId)}`);
            if (filters.categoryId) params.push(`categoryId=${encodeURIComponent(filters.categoryId)}`);
            if (filters.search) params.push(`search=${encodeURIComponent(filters.search)}`);
            if (filters.unlinked) params.push('unlinked=1');
            return API.request('GET', `/links?${params.join('&')}`);
        },
        /** @returns {Promise<Answer<'getLinksSummary'>>} */
        summary: () => API.request('GET', '/links/summary'),
        /** @returns {Promise<Answer<'putLinks'>>} */
        setStatus: (id, status) => API.request('PUT', `/links/${id}`, { status }),
        /** @returns {Promise<Answer<'postLinks'>>} */
        addManual: (primarySourceId, primaryKey, backupSourceId, streamId) =>
            API.request('POST', '/links', { primarySourceId, primaryKey, backupSourceId, streamId }),
        /** @returns {Promise<Answer<'postLinksApprovePending'>>} */
        approvePending: (categoryId, backupSourceId = null, { keepalive = false } = {}) =>
            API.request('POST', '/links/approve-pending', backupSourceId ? { categoryId, backupSourceId } : { categoryId }, { keepalive }),
        /** @returns {Promise<Answer<'postLinksRelink'>>} */
        relink: () => API.request('POST', '/links/relink')
    },

    // Library (0121, W2.1): the same browsing API the Apple client uses. Rows carry
    // the bare channel id, its number, a /api/logo/ path and now/next; only visible
    // channels are listed.
    library: {
        // C-AB (1027): every category, the ones this account hides from its Apple TV Guide too: the web's Guide, Live TV
        // and admin pages name every group the full channel feed lists (the web does not hide categories yet).
        /** @returns {Promise<Answer<'getLibraryCategories'>>} */
        categories: () => API.request('GET', '/library/categories?all=1'),
        /** @returns {Promise<Answer<'putLibraryCategoriesSport'>>} */
        setCategorySport: (sourceId, categoryId, sport) => API.request('PUT', '/library/categories/sport', { sourceId, categoryId, sport }), // 0146 (C-H)
        /** @returns {Promise<Answer<'getLibraryChannels'>>} */
        channels: ({ limit = 200, offset = 0, category = null, search = null } = {}) => {
            const params = [`limit=${limit}`, `offset=${offset}`];
            if (category) params.push(`category=${encodeURIComponent(category)}`);
            if (search) params.push(`search=${encodeURIComponent(search)}`);
            return API.request('GET', `/library/channels?${params.join('&')}`);
        },
        // Every visible channel, page by page (the route returns at most 200 at a time).
        /** @returns {Promise<any[]>} */
        allChannels: async () => {
            const first = await API.library.channels({ limit: 200, offset: 0 });
            const pages = [first];
            const rest = [];
            for (let offset = first.channels.length; offset < first.total && first.channels.length > 0; offset += 200) {
                rest.push(API.library.channels({ limit: 200, offset }));
            }
            pages.push(...await Promise.all(rest));
            return pages.flatMap(p => p.channels || []);
        },
        // 0111: changes when the guide's data (or the build) does; F7 checks it before reloading.
        /** @returns {Promise<Answer<'getLibraryGuideVersion'>>} */
        guideVersion: () => API.request('GET', '/library/guide/version'),
        /** @param {{ start?: number, end?: number, limit?: number, cursor?: string, category?: string }} [query] @returns {Promise<Answer<'getLibraryGuide'>>} */
        guide: ({ start, end, limit = 500, cursor = null, category = null } = {}) => {
            const params = [`start=${start}`, `end=${end}`, `limit=${limit}`];
            if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
            if (category) params.push(`category=${encodeURIComponent(category)}`);
            return API.request('GET', `/library/guide?${params.join('&')}`);
        },
        /** @returns {Promise<Answer<'getLibraryFavourites'>>} */
        favourites: () => API.request('GET', '/library/favourites'),
        // #57 (C-Y): channels, programmes, sport events, teams and recordings for one query (2-100 characters).
        /** @returns {Promise<Answer<'getLibrarySearch'>>} */
        search: (q, limit = 20) => API.request('GET', `/library/search?q=${encodeURIComponent(q)}&limit=${limit}`)
    },

    // Server status (admin; 0124)
    status: {
        // #129 (0370): `details: false` asks only for what the page shows with "Show details" closed.
        get: ({ details = true } = {}) => API.request('GET', details ? '/status' : '/status?details=0'),
        // #45: the newest database backup as { blob, name }, fetched with the sign-in header.
        /** @returns {Promise<any>} */
        async downloadBackup() {
            const r = await API.authFetch('/api/status/backup/latest');
            if (!r.ok) {
                let message = `Server responded with ${r.status}`;
                try { message = (await r.json()).error || message; } catch (e) { /* not json */ }
                throw Object.assign(new Error(message), { status: r.status });
            }
            const m = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '');
            return { blob: await r.blob(), name: m ? m[1] : 'pigtv-backup.db.gz' };
        }
    },

    // What this server can do: its feature flags
    /** @returns {Promise<Answer<'getInfo'>>} */
    info: () => API.request('GET', '/info'),

    // Sport: the pages (C-R, C-P, C-T, C-Q, C-X), what the account follows (C-U), and the admin's checks (C-I)
    sports: {
        /** @returns {Promise<Answer<'getSportsFront'>>} */
        front: () => API.request('GET', '/sports/front'),
        /** @returns {Promise<Answer<'getSportsPagesPreferences'>>} */
        pagePreferences: () => API.request('GET', '/sports/pages/preferences'),
        /** One sport's or league's page. `key`: nfl, f1, cricket, `events:…`, else a league's own; `period` (C-X): a round, day or month from its strip. */
        /** @param {string} key @param {{ league?: string, period?: string }} [query] @returns {Promise<any>} */
        page: (key, { league, period } = {}) => {
            let url = ['nfl', 'f1', 'cricket'].includes(key) ? `/sports/pages/${key}`
                : key.startsWith('events:') ? `/sports/pages/events?league=${encodeURIComponent(league)}` : `/sports/pages/league/${encodeURIComponent(league)}`;
            if (period) url += `${url.includes('?') ? '&' : '?'}period=${encodeURIComponent(period)}`;
            return API.request('GET', url);
        },
        /** @returns {Promise<Answer<'getSportsCatalog'>>} */
        catalog: () => API.request('GET', '/sports/catalog'),
        follows: () => API.request('GET', '/sports/follows'),
        setFollows: (follows) => API.request('PUT', '/sports/follows', follows),
        /** @returns {Promise<Answer<'getSportsNames'>>} */
        names: (league) => API.request('GET', `/sports/names?league=${encodeURIComponent(league)}`),
        /** @returns {Promise<Answer<'getSportsSuggestions'>>} */
        suggestions: () => API.request('GET', '/sports/suggestions'),
        /** @returns {Promise<Answer<'postSportsSuggestionsDecline'>>} */
        declineSuggestion: (team, league) => API.request('POST', '/sports/suggestions/decline', { team, league }),
        /** @returns {Promise<Answer<'getSportsPreferences'>>} */
        preferences: () => API.request('GET', '/sports/preferences'),
        /** @returns {Promise<Answer<'putSportsPreferences'>>} */
        savePreferences: (data) => API.request('PUT', '/sports/preferences', data),
        /** @returns {Promise<Answer<'getSportsCategories'>>} */
        categories: () => API.request('GET', '/sports/categories'), // 0147
        /** @returns {Promise<Answer<'getSportsFollow'>>} */
        follow: () => API.request('GET', '/sports/follow'), // 0148
        /** @returns {Promise<Answer<'getSportsPreview'>>} */
        preview: () => API.request('GET', '/sports/preview')
    },

    // Channel numbers (admin; 0117 C-A, web editor 0123)
    lineup: {
        /** @returns {Promise<Answer<'getLineup'>>} */
        get: () => API.request('GET', '/lineup'),
        /** @returns {Promise<Answer<'putLineupNumbers'>>} */
        saveNumbers: (numbers) => API.request('PUT', '/lineup/numbers', { numbers })
    },

    // EPG matching (admin, 0134)
    epg: {
        /** @returns {Promise<Answer<'getEpgUnmatched'>>} */
        unmatched: () => API.request('GET', '/epg/unmatched'),
        /** @returns {Promise<Answer<'getEpgUnmatched'>>} */
        anyUnmatched: () => API.request('GET', '/epg/unmatched?limit=1'), // is there one at all
        /** @returns {Promise<Answer<'getEpgChannels'>>} */
        searchChannels: (search) => API.request('GET', `/epg/channels?search=${encodeURIComponent(search)}`),
        /** @returns {Promise<Answer<'getEpgMappings'>>} */
        mappings: () => API.request('GET', '/epg/mappings'),
        /** @returns {Promise<Answer<'putEpgMapping'>>} */
        setMapping: (sourceId, channelId, tvgId) => API.request('PUT', '/epg/mapping', { sourceId, channelId, tvgId }),
        // R10: map every clearly-matched channel at once (preview, apply as a batch, undo a batch).
        /** @returns {Promise<Answer<'getEpgAutoMap'>>} */
        autoMapPreview: () => API.request('GET', '/epg/auto-map'),
        /** @returns {Promise<Answer<'postEpgAutoMap'>>} */
        autoMapApply: () => API.request('POST', '/epg/auto-map', {}),
        /** @returns {Promise<Answer<'deleteEpgAutoMap'>>} */
        autoMapUndo: (batch) => API.request('DELETE', `/epg/auto-map/${encodeURIComponent(batch)}`)
    },

    // Channels (hidden items)
    channels: {
        /** @returns {Promise<Answer<'postChannelsHide'>>} */
        hide: (sourceId, itemType, itemId) => API.request('POST', '/channels/hide', { sourceId, itemType, itemId }),
        /** @returns {Promise<Answer<'postChannelsShow'>>} */
        show: (sourceId, itemType, itemId) => API.request('POST', '/channels/show', { sourceId, itemType, itemId }),
        /** @returns {Promise<Answer<'postChannelsHideBulk'>>} */
        bulkHide: (items) => API.request('POST', '/channels/hide/bulk', { items }),
        /** @returns {Promise<Answer<'postChannelsShowBulk'>>} */
        bulkShow: (items) => API.request('POST', '/channels/show/bulk', { items }),
        // #10 (0347): groups a provider added since the last sync, which arrive hidden
        /** @returns {Promise<Answer<'getChannelsNewGroups'>>} */
        newGroups: (sourceId) => API.request('GET', `/channels/new-groups?sourceId=${encodeURIComponent(sourceId)}`),
        /** @returns {Promise<Answer<'postChannelsNewGroupsDismiss'>>} */
        dismissNewGroups: (sourceId, categoryIds) => API.request('POST', '/channels/new-groups/dismiss', { sourceId, categoryIds })
    },

    // Favorites
    favorites: {
        // Codex r7: the channel's identity (stableId), when it has one, so the server writes THAT channel
        /** @returns {Promise<Answer<'postFavorites'>>} */
        add: (sourceId, itemId, itemType = 'channel', stableId = null) =>
            API.request('POST', '/favorites', { sourceId, itemId, itemType, ...(stableId ? { stableId } : {}) }),
        /** @returns {Promise<Answer<'deleteFavorites'>>} */
        remove: (sourceId, itemId, itemType = 'channel', stableId = null) =>
            API.request('DELETE', '/favorites', { sourceId, itemId, itemType, ...(stableId ? { stableId } : {}) })
    },

    // Settings
    settings: {
        /** @returns {Promise<Answer<'getSettings'> & Record<string, any>>} */
        get: () => API.request('GET', '/settings'),
        /** @returns {Promise<Answer<'putSettings'>>} */
        update: (data) => API.request('PUT', '/settings', data),
        /** @returns {Promise<Answer<'getSettingsSyncStatus'>>} */
        syncStatus: () => API.request('GET', '/settings/sync-status'),
        /** @returns {Promise<Answer<'getSettingsHwInfo'>>} */
        hardware: () => API.request('GET', '/settings/hw-info'),
        /** @returns {Promise<Answer<'postSettingsHwInfoRefresh'>>} */
        detectHardware: () => API.request('POST', '/settings/hw-info/refresh'), // #61: probe again
        /** @returns {Promise<Answer<'postSettingsNotifyTest'>>} */
        testNotification: () => API.request('POST', '/settings/notify-test')
    },

    // Paired devices (Apple TV, iPad, iPhone)
    devices: {
        /** @returns {Promise<Answer<'getDevices'>>} */
        getAll: () => API.request('GET', '/devices'),
        /** @returns {Promise<Answer<'getDevicesPairPending'>>} */
        pending: (code) => API.request('GET', `/devices/pair/pending?code=${encodeURIComponent(code)}`),
        /** @returns {Promise<Answer<'postDevicesPairApprove'>>} */
        approve: (code) => API.request('POST', '/devices/pair/approve', { code }),
        /** @returns {Promise<Answer<'deleteDevices'>>} */
        revoke: (id) => API.request('DELETE', `/devices/${id}`)
    },

    // DVR / Recordings
    transcode: {
        // Mounted behind the same streamAuth middleware as every other
        // /api/transcode route (segments, playlists), which is always on (R01).
        // killAllSessions also needs an admin.
        killSession: (id) => API.authFetch(`/api/transcode/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(r => r.json()),
        killAllSessions: () => API.authFetch('/api/transcode/sessions/all', { method: 'DELETE' }).then(r => r.json())
    },

    recordings: {
        /** @returns {Promise<Answer<'postRecordingsSchedule'>>} */
        schedule: (data) => API.request('POST', '/recordings/schedule', data),
        /** @returns {Promise<Answer<'getRecordingsScheduled'>>} */
        getScheduled: () => API.request('GET', '/recordings/scheduled'),
        /** @returns {Promise<Answer<'putRecordingsScheduled'>>} */
        updateScheduled: (id, patch) => API.request('PUT', `/recordings/scheduled/${id}`, patch),
        // #329: to another channel or airing in one step; refused (409), nothing has changed
        /** @returns {Promise<Answer<'postRecordingsScheduledMove'>>} */
        moveScheduled: (id, to) => API.request('POST', `/recordings/scheduled/${id}/move`, to),
        // 0156: also lists schedules that ended up missed or failed in the last 7 days.
        /** @returns {Promise<Answer<'getRecordingsScheduled'>>} */
        getScheduledWithRecent: () => API.request('GET', '/recordings/scheduled?include=recent'),
        /** @returns {Promise<Answer<'getRecordingsActive'>>} */
        getActive: () => API.request('GET', '/recordings/active'),
        /** @returns {Promise<Answer<'postRecordingsDetectAds'>>} */
        detectAds: (id) => API.request('POST', `/recordings/${id}/detect-ads`), // #62: find (or find again) commercial breaks
        /** @returns {Promise<Answer<'getRecordingsMarkers'>>} */
        getMarkers: (id) => API.request('GET', `/recordings/${id}/markers`),
        // #417 (C-M "Cancel only"): cancels or stops an upcoming/running schedule and never deletes. One that failed or
        // was missed meanwhile (an Undo's 10 s) answers 409 `ended`, unknown 410 `gone`: nothing to cancel
        // (nothingToCancel), never a reason to send the DELETE, which would remove its failed recordings and files.
        /** @returns {Promise<Answer<'postRecordingsScheduledCancel'>>} */
        cancelScheduled: (id, { keepalive = false } = {}) => API.request('POST', `/recordings/scheduled/${id}/cancel`, null, { keepalive }),
        // Only Recent problems' explicit Delete (RecordingsPage.deleteProblem, 0207): it removes failed recordings and files too.
        /** @returns {Promise<Answer<'deleteRecordingsScheduled'>>} */
        deleteScheduled: (id, { keepalive = false } = {}) => API.request('DELETE', `/recordings/scheduled/${id}`, null, { keepalive }),
        // #12 (D-42), #417 (C-M "Checked choice"): "Record this one instead" over exactly the winners shown; when they
        // have changed nothing is chosen (409 `clashChanged`) and the page shows the clash again.
        /** @returns {Promise<Answer<'postRecordingsScheduledChooseChecked'>>} */
        chooseScheduled: (id, beatenBy) => API.request('POST', `/recordings/scheduled/${id}/choose/checked`, { beatenBy }),
        // #417: a cancel's answer that there is nothing left to cancel (it ended, failed or missed, or is gone).
        nothingToCancel: (err) => !!err && (err.status === 410 || (err.status === 409 && err.code === 'ended')),
        // 0207: where this login stopped watching. position_sec in seconds.
        /** @returns {Promise<Answer<'getRecordingsPosition'>>} */
        getPosition: (id) => API.request('GET', `/recordings/${id}/position`),
        /** @returns {Promise<Answer<'putRecordingsPosition'>>} */
        setPosition: (id, positionSec, watched) => API.request('PUT', `/recordings/${id}/position`,
            watched === undefined ? { position_sec: positionSec } : { position_sec: positionSec, watched }),
        /** @returns {Promise<Answer<'getRecordings'>>} */
        getAll: () => API.request('GET', '/recordings'),
        // R5: recording rules ("record my team", "record this series").
        /** @returns {Promise<Answer<'getRecordingsRules'>>} */
        getRules: () => API.request('GET', '/recordings/rules'),
        /** @returns {Promise<Answer<'postRecordingsRules'>>} */
        addRule: (rule) => API.request('POST', '/recordings/rules', rule),
        /** @returns {Promise<Answer<'putRecordingsRules'>>} */
        updateRule: (id, patch, { keepalive = false } = {}) => API.request('PUT', `/recordings/rules/${id}`, patch, { keepalive }),
        /** @returns {Promise<Answer<'deleteRecordingsRules'>>} */
        deleteRule: (id, { keepalive = false } = {}) => API.request('DELETE', `/recordings/rules/${id}`, null, { keepalive }),
        /** @returns {Promise<Answer<'deleteRecordings'>>} */
        delete: (id, { keepalive = false } = {}) => API.request('DELETE', `/recordings/${id}`, null, { keepalive }),
        // #62: the address to play, asking again while it says {status: 'preparing'}; 'watch' for one still recording.
        /** @returns {Promise<Answer<'getRecordingsPlayback'>>} */
        playback: (id) => API.request('GET', `/recordings/${id}/playback?async=1`),
        /** @returns {Promise<Answer<'getRecordingsWatch'>>} */
        watch: (id) => API.request('GET', `/recordings/${id}/watch`),
        downloadUrl: (id) => API.withStreamToken(`/api/recordings/${id}/download`)
    },

    // Users (admin only)
    users: {
        /** @returns {Promise<Answer<'getAuthUsers'>>} */
        getAll: () => API.request('GET', '/auth/users'),
        /** @returns {Promise<Answer<'postAuthUsers'>>} */
        create: (data) => API.request('POST', '/auth/users', data),
        /** @returns {Promise<Answer<'putAuthUsers'>>} */
        update: (id, data) => API.request('PUT', `/auth/users/${id}`, data),
        /** @returns {Promise<Answer<'deleteAuthUsers'>>} */
        delete: (id) => API.request('DELETE', `/auth/users/${id}`)
    }
};

// Make API available globally
window.API = API;
