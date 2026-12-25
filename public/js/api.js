/**
 * API Client - Frontend API wrapper for PigTV
 */

const API = {
    keepaliveBytes: 0, // bodies of keepalive requests still on their way

    /**
     * Make API request. `{ keepalive: true }` sends it so that it outlives the page (the same sign-in header and JSON
     * body), for a change sent while the page is being left.
     */
    async request(method, endpoint, data = null, { keepalive = false } = {}) {
        const options = {
            method,
            headers: {
                'Content-Type': 'application/json'
            }
        };
        if (data) {
            options.body = JSON.stringify(data);
        }

        // #276: a request sent while the page goes away (a change waiting for its Undo notice) outlives the page.
        // #557: the browser refuses keepalive past 64 KB, counted in bytes across every such request in flight.
        const bytes = keepalive && options.body ? new TextEncoder().encode(options.body).length : 0;
        if (keepalive && API.keepaliveBytes + bytes <= 60000) options.keepalive = true;
        const held = options.keepalive ? bytes : 0;

        API.keepaliveBytes += held;
        let response;
        try { response = await API.authFetch(`/api${endpoint}`, options); }
        finally { API.keepaliveBytes -= held; }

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
    authFetch(url, options = {}) {
        const token = localStorage.getItem('authToken');
        const headers = { ...(options.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
        return fetch(url, { ...options, headers });
    },

    // Sources
    sources: {
        getAll: () => API.request('GET', '/sources'),
        getById: (id) => API.request('GET', `/sources/${id}`),
        create: (data) => API.request('POST', '/sources', data),
        update: (id, data) => API.request('PUT', `/sources/${id}`, data),
        delete: (id, losing = '') => (losing ? API.request('DELETE', `/sources/${id}?losing=${encodeURIComponent(losing)}`) : API.request('DELETE', `/sources/${id}`)),
        deletePreview: (id) => API.request('GET', `/sources/${encodeURIComponent(id)}/delete-preview`), // #15: what is only on it
        toggle: (id) => API.request('POST', `/sources/${id}/toggle`),
        test: (id) => API.request('POST', `/sources/${id}/test`),
        testDetails: (details) => API.request('POST', '/sources/test', details), // #330: before a provider is saved
        sync: (id, options) => API.request('POST', `/sources/${id}/sync`, options), // Manual sync (#42: { acceptSmaller })
        getStatus: () => API.request('GET', '/sources/status'), // Get all statuses
        estimateByUrl: (url, type) => API.request('POST', '/sources/estimate', { url, type }), // Estimate by URL (before creation)
        catalogue: (id) => API.request('GET', `/sources/${id}/catalogue?type=live`), // Sources picker (0120)
        // Providers (0172; admin): settings, account info and a backup's channels for the manual pick
        providers: () => API.request('GET', '/sources/providers'),
        reminders: () => API.request('GET', '/providers/reminders'), // accounts about to end
        setOrder: (ids) => API.request('PUT', '/sources/order', { ids }), // 0182: the card order is the roles
        disablePreview: (id) => API.request('GET', `/sources/${encodeURIComponent(id)}/disable-preview`),
        promotionPreview: (id) => API.request('GET', `/sources/${encodeURIComponent(id)}/promotion-preview`), // #15
        account: (id) => API.request('GET', `/sources/${id}/account`),
        checkAccount: (id) => API.request('POST', `/sources/${id}/account/check`),
        backupChannels: (id, search = '', limit = 50) =>
            API.request('GET', `/sources/${id}/backup-channels?search=${encodeURIComponent(search || '')}&limit=${limit}`),
    },

    // Backup links (0172; admin): the review page's calls (0171)
    links: {
        // filters: { status, backupSourceId, categoryId, search, unlinked }; empty ones are left out
        list: (filters = {}, offset = 0, limit = 100) => {
            const params = [`offset=${offset}`, `limit=${limit}`];
            if (filters.status) params.push(`status=${encodeURIComponent(filters.status)}`);
            if (filters.backupSourceId) params.push(`backupSourceId=${encodeURIComponent(filters.backupSourceId)}`);
            if (filters.categoryId) params.push(`categoryId=${encodeURIComponent(filters.categoryId)}`);
            if (filters.search) params.push(`search=${encodeURIComponent(filters.search)}`);
            if (filters.unlinked) params.push('unlinked=1');
            return API.request('GET', `/links?${params.join('&')}`);
        },
        summary: () => API.request('GET', '/links/summary'),
        setStatus: (id, status) => API.request('PUT', `/links/${id}`, { status }),
        addManual: (primarySourceId, primaryKey, backupSourceId, streamId) =>
            API.request('POST', '/links', { primarySourceId, primaryKey, backupSourceId, streamId }),
        approvePending: (categoryId, backupSourceId = null, { keepalive = false } = {}) =>
            API.request('POST', '/links/approve-pending', backupSourceId ? { categoryId, backupSourceId } : { categoryId }, { keepalive }),
        relink: () => API.request('POST', '/links/relink')
    },

    // Library (0121, W2.1): the same browsing API the Apple client uses. Rows carry
    // the bare channel id, its number, a /api/logo/ path and now/next; only visible
    // channels are listed.
    library: {
        // C-AB (1027): every category, the ones this account hides from its Guide too, each with `hidden`: the Guide leaves
        // those out itself; Live TV and the admin pages name every group the full channel feed lists.
        categories: () => API.request('GET', '/library/categories?all=1'),
        saveCategories: (lists) => API.request('PUT', '/me/guide-categories', lists, { keepalive: true }), // C-AB: { order, hidden }, the whole list
        setCategorySport: (sourceId, categoryId, sport) => API.request('PUT', '/library/categories/sport', { sourceId, categoryId, sport }), // 0146 (C-H)
        channels: ({ limit = 200, offset = 0, category = null, search = null } = {}) => {
            const params = [`limit=${limit}`, `offset=${offset}`];
            if (category) params.push(`category=${encodeURIComponent(category)}`);
            if (search) params.push(`search=${encodeURIComponent(search)}`);
            return API.request('GET', `/library/channels?${params.join('&')}`);
        },
        // Every visible channel, page by page (the route returns at most 200 at a time).
        allChannels: async () => {
            // #490: a list that changed between pages (a provider sync) is read again from the start, a few times at most;
            // one that never holds still is shown as it was read, each channel once.
            for (let attempt = 1; ; attempt++) {
                const first = await API.library.channels({ limit: 200, offset: 0 });
                const rest = [];
                for (let offset = first.channels.length; offset < first.total && first.channels.length > 0; offset += 200) {
                    rest.push(API.library.channels({ limit: 200, offset }));
                }
                const pages = [first, ...await Promise.all(rest)];
                const one = pages.every(p => p.revision === first.revision);
                if (!one && attempt < 3) continue;
                const all = pages.flatMap(p => p.channels || []);
                return one ? all : [...new Map(all.map(c => [`${c.sourceId}:${c.id}`, c])).values()];
            }
        },
        // 0111: changes when the guide's data (or the build) does; F7 checks it before reloading.
        guideVersion: () => API.request('GET', '/library/guide/version'),
        guide: ({ start, end, limit = 500, cursor = null, category = null } = {}) => {
            const params = [`start=${start}`, `end=${end}`, `limit=${limit}`];
            if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
            if (category) params.push(`category=${encodeURIComponent(category)}`);
            return API.request('GET', `/library/guide?${params.join('&')}`);
        },
        favourites: () => API.request('GET', '/library/favourites'),
        // #57 (C-Y): channels, programmes, sport events, teams and recordings for one query (2-100 characters).
        search: (q, limit = 20) => API.request('GET', `/library/search?q=${encodeURIComponent(q)}&limit=${limit}`)
    },

    // Server status (admin; 0124)
    status: {
        // #129 (0370): `details: false` asks only for what the page shows with "Show details" closed.
        get: ({ details = true } = {}) => API.request('GET', details ? '/status' : '/status?details=0'),
        // #45: the newest database backup as { blob, name }, fetched with the sign-in header.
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
    info: () => API.request('GET', '/info'),

    // Sport: the pages (C-R, C-P, C-T, C-Q, C-X), what the account follows (C-U), and the admin's checks (C-I)
    sports: {
        front: () => API.request('GET', '/sports/front'),
        /** The games to come to the end of each season, a page at a time (C-AC). */
        upcoming: ({ scope, league, team, limit, cursor } = {}) => {
            const params = [`scope=${encodeURIComponent(scope)}`, `limit=${limit}`];
            if (league) params.push(`league=${encodeURIComponent(league)}`);
            if (team) params.push(`team=${encodeURIComponent(team)}`);
            if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
            return API.request('GET', `/sports/upcoming?${params.join('&')}`);
        },
        pagePreferences: () => API.request('GET', '/sports/pages/preferences'),
        catalog: () => API.request('GET', '/sports/catalog'),
        follows: () => API.request('GET', '/sports/follows'),
        setFollows: (follows) => API.request('PUT', '/sports/follows', follows, { keepalive: true }),
        names: (league) => API.request('GET', `/sports/names?league=${encodeURIComponent(league)}`),
        searchNames: (q) => API.request('GET', `/sports/names/search?q=${encodeURIComponent(q)}`), // 1.16.0 (C-U)
        suggestions: () => API.request('GET', '/sports/suggestions'),
        declineSuggestion: (team, league) => API.request('POST', '/sports/suggestions/decline', { team, league }),
        preferences: () => API.request('GET', '/sports/preferences'),
        savePreferences: (data) => API.request('PUT', '/sports/preferences', data, { keepalive: true }),
        categories: () => API.request('GET', '/sports/categories'), // 0147
        follow: () => API.request('GET', '/sports/follow'), // 0148
        preview: () => API.request('GET', '/sports/preview')
    },

    // Channel numbers (admin; 0117 C-A, web editor 0123)
    lineup: {
        get: () => API.request('GET', '/lineup'),
        saveNumbers: (numbers) => API.request('PUT', '/lineup/numbers', { numbers })
    },

    // EPG matching (admin, 0134)
    epg: {
        unmatched: () => API.request('GET', '/epg/unmatched'),
        anyUnmatched: () => API.request('GET', '/epg/unmatched?limit=1'), // is there one at all
        searchChannels: (search) => API.request('GET', `/epg/channels?search=${encodeURIComponent(search)}`),
        mappings: () => API.request('GET', '/epg/mappings'),
        setMapping: ({ sourceId, id, stableId, name }, tvgId) => API.request('PUT', '/epg/mapping', { sourceId, channelId: id, stableId, name, tvgId }),
        // R10: map every clearly-matched channel at once (preview, apply as a batch, undo a batch).
        autoMapPreview: () => API.request('GET', '/epg/auto-map'),
        autoMapApply: () => API.request('POST', '/epg/auto-map', {}),
        autoMapUndo: (batch) => API.request('DELETE', `/epg/auto-map/${encodeURIComponent(batch)}`)
    },

    // Channels (hidden items)
    channels: {
        show: (sourceId, itemType, itemId) => API.request('POST', '/channels/show', { sourceId, itemType, itemId }),
        bulkHide: (items) => API.request('POST', '/channels/hide/bulk', { items }),
        bulkShow: (items) => API.request('POST', '/channels/show/bulk', { items }),
        // #10 (0347): groups a provider added since the last sync, which arrive hidden
        newGroups: (sourceId) => API.request('GET', `/channels/new-groups?sourceId=${encodeURIComponent(sourceId)}`),
        dismissNewGroups: (sourceId, categoryIds) => API.request('POST', '/channels/new-groups/dismiss', { sourceId, categoryIds })
    },

    // Favorites
    favorites: {
        // Codex r7: the channel's identity (stableId), when it has one, so the server writes THAT channel
        add: (sourceId, itemId, itemType = 'channel', stableId = null) =>
            API.request('POST', '/favorites', { sourceId, itemId, itemType, ...(stableId ? { stableId } : {}) }),
        remove: (sourceId, itemId, itemType = 'channel', stableId = null) =>
            API.request('DELETE', '/favorites', { sourceId, itemId, itemType, ...(stableId ? { stableId } : {}) })
    },

    // Settings
    settings: {
        get: () => API.request('GET', '/settings'),
        update: (data) => API.request('PUT', '/settings', data, { keepalive: true }), // #557: a slow save outlives the tab
        hardware: () => API.request('GET', '/settings/hw-info'),
        detectHardware: () => API.request('POST', '/settings/hw-info/refresh'), // #61: probe again
        testNotification: () => API.request('POST', '/settings/notify-test')
    },

    // Paired devices (Apple TV, iPad, iPhone)
    devices: {
        getAll: () => API.request('GET', '/devices'),
        pending: (code) => API.request('GET', `/devices/pair/pending?code=${encodeURIComponent(code)}`),
        approve: (code) => API.request('POST', '/devices/pair/approve', { code }),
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
        schedule: (data) => API.request('POST', '/recordings/schedule', data),
        getScheduled: () => API.request('GET', '/recordings/scheduled'),
        updateScheduled: (id, patch) => API.request('PUT', `/recordings/scheduled/${id}`, patch),
        // #329: to another channel or airing in one step; refused (409), nothing has changed
        moveScheduled: (id, to) => API.request('POST', `/recordings/scheduled/${id}/move`, to),
        // 0156: also lists schedules that ended up missed or failed in the last 7 days.
        getScheduledWithRecent: () => API.request('GET', '/recordings/scheduled?include=recent'),
        getActive: () => API.request('GET', '/recordings/active'),
        detectAds: (id) => API.request('POST', `/recordings/${id}/detect-ads`), // #62: find (or find again) commercial breaks
        // #378: preview pictures for the line, as sheets; {status: 'preparing'} while the server makes them
        getThumbnails: (id) => API.request('GET', `/recordings/${id}/thumbnails`),
        async getThumbnailSheet(path) {
            const res = await API.authFetch(path);
            if (!res.ok) throw Object.assign(new Error('No such preview sheet'), { status: res.status });
            return res.blob();
        },
        getMarkers: (id) => API.request('GET', `/recordings/${id}/markers`),
        // #417 (C-M "Cancel only"): cancels or stops an upcoming/running schedule and never deletes. One that failed or
        // was missed meanwhile (an Undo's 10 s) answers 409 `ended`, unknown 410 `gone`: nothing to cancel
        // (nothingToCancel), never a reason to send the DELETE, which would remove its failed recordings and files.
        // A Cancel (never a Stop) says `booking`, the row the person saw (null: not known): the server then refuses one that
        // has started or been moved to another channel or airing since (notCancelled), and nothing changes.
        cancelScheduled: (id, { keepalive = false, booking } = {}) => API.request('POST', `/recordings/scheduled/${id}/cancel`,
            booking === undefined ? null : { notStarted: true, ...(booking && booking.channel_item_id ? { expect: { sourceId: booking.source_id,
                channelItemId: String(booking.channel_item_id), stableId: booking.channel_stable_id || null, programStart: Number(booking.program_start) } } : {}) }, { keepalive }),
        // Only Recent problems' explicit Delete (RecordingsPage.deleteProblem, 0207): it removes failed recordings and files too.
        deleteScheduled: (id, { keepalive = false } = {}) => API.request('DELETE', `/recordings/scheduled/${id}`, null, { keepalive }),
        // #12 (D-42), #417 (C-M "Checked choice"): "Record this one instead" over exactly the winners shown; when they
        // have changed nothing is chosen (409 `clashChanged`) and the page shows the clash again.
        chooseScheduled: (id, beatenBy) => API.request('POST', `/recordings/scheduled/${id}/choose/checked`, { beatenBy }),
        // #417: a cancel's answer that there is nothing left to cancel (it ended, failed or missed, or is gone).
        nothingToCancel: (err) => !!err && (err.status === 410 || (err.status === 409 && err.code === 'ended')),
        // What to say of a cancel refused because the recording has started or moved since; null for any other failure.
        notCancelled(err, title) {
            if (!err || err.status !== 409) return null;
            if (err.code === 'started') return `${title ? `${title} has` : 'It has'} started recording, so it was not cancelled.`;
            if (err.code === 'moved') return `${title ? `${title} is` : 'It is'} no longer set to record there, so nothing was cancelled.`;
            return null;
        },
        // 0207: where this login stopped watching. position_sec in seconds.
        getPosition: (id) => API.request('GET', `/recordings/${id}/position`),
        setPosition: (id, positionSec, watched) => API.request('PUT', `/recordings/${id}/position`,
            watched === undefined ? { position_sec: positionSec } : { position_sec: positionSec, watched }),
        getAll: () => API.request('GET', '/recordings'),
        // R5: recording rules ("record my team", "record this series").
        getRules: () => API.request('GET', '/recordings/rules'),
        addRule: (rule) => API.request('POST', '/recordings/rules', rule),
        updateRule: (id, patch, { keepalive = false } = {}) => API.request('PUT', `/recordings/rules/${id}`, patch, { keepalive }),
        deleteRule: (id, { keepalive = false } = {}) => API.request('DELETE', `/recordings/rules/${id}`, null, { keepalive }),
        delete: (id, { keepalive = false } = {}) => API.request('DELETE', `/recordings/${id}`, null, { keepalive }),
        // #62: the address to play, asking again while it says {status: 'preparing'}; 'watch' for one still recording.
        playback: (id) => API.request('GET', `/recordings/${id}/playback?async=1&audio=1`),
        watch: (id) => API.request('GET', `/recordings/${id}/watch`),
        downloadUrl: (id) => API.withStreamToken(`/api/recordings/${id}/download`),
        partUrl: (id, part) => API.withStreamToken(`/api/recordings/${id}/download?part=${part}`)
    },

    // Users (admin only)
    users: {
        getAll: () => API.request('GET', '/auth/users'),
        create: (data) => API.request('POST', '/auth/users', data),
        update: (id, data) => API.request('PUT', `/auth/users/${id}`, data),
        delete: (id) => API.request('DELETE', `/auth/users/${id}`)
    }
};

// Make API available globally
window.API = API;
