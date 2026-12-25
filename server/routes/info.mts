/**
 * Server info
 *
 * What a client needs to know before it starts making assumptions. Without
 * this, every server-side change is potentially breaking: a client has no way
 * to tell an old PigTV from a new one, so it must either assume the worst or
 * fail in confusing ways.
 *
 * Unauthenticated on purpose — a client has to be able to check what it is
 * talking to before it has a token, and nothing here is sensitive.
 */

import { createRequire } from 'node:module';
import express from 'express';
import type { Request, Response } from 'express';
import { settings } from '../db.mts';

const lazyRequire = createRequire(import.meta.url);
const router = express.Router();

// Bumped when the API changes in a way a client must notice. The package
// version tracks the product; this tracks the contract, and they move at
// different rates.
const API_VERSION = 1;

// D-89: which app builds this server goes with. It moves only when the app and the server need each other's newer build;
// a server that does not send it counts as 0.
const PAIRING = 1;

async function sendInfo(req: Request, res: Response): Promise<void> {
    const pkg = lazyRequire('../../package.json');
    const build = lazyRequire('../version.mts').default;

    // Comskip's build is allowed to fail, so whether it is actually present
    // has to be reported rather than assumed.
    let comskipAvailable = false;
    try {
        comskipAvailable = await lazyRequire('../services/adDetect.mts').isAvailable();
    } catch (e) { /* reported as unavailable */ }

    // Left out when it cannot be read: a client then cannot tell, and says nothing is the same server.
    let serverId: string | undefined;
    try {
        serverId = lazyRequire('../services/serverId.mts').serverId();
    } catch (e) { console.error('[Info] server id not read:', (e as Error).message); }

    res.json({
        name: 'PigTV',
        version: pkg.version,
        // Which build this actually is, for testing: a client can show the
        // server's build alongside its own. See server/version.mts.
        build: build.build,
        commit: build.commit,
        builtAt: build.builtAt,
        display: build.display,
        apiVersion: API_VERSION,
        pairing: PAIRING,
        serverId,

        // Feature flags rather than version comparisons: a client should ask
        // whether something exists, not infer it from a version number.
        features: {
            playbackResolve: true,   // POST /api/playback/resolve
            library: true,           // /api/library/*
            guide: true,             // /api/library/guide
            devicePairing: true,     // /api/devices/pair/*
            recordings: true,        // DVR

            // Behaviours a client may want to switch on, added after the flags above. A client
            // asks for the flag rather than guessing from a version number; an older server
            // simply does not list it. The Apple app from build 196 (server 0476 or newer) no longer
            // reads most of them and assumes they are on: keep them true (CLIENT-CONTRACT Rules).
            recordingPositions: true,        // 0207: GET/PUT /api/recordings/:id/position; /api/recordings rows carry position_sec + watched
            recordingPlaybackPolling: true,  // GET /api/recordings/:id/playback?async=1 may answer 202 {status:'preparing'}
            scheduledWaiting: true,          // /api/recordings/scheduled includes status 'waiting' and it can be cancelled
            viewerConflict: true,            // POST /api/playback/resolve may answer 409 conflict.type 'viewer-in-progress'
            epgLogoFallback: true,           // /api/library/* fill a missing logo from the EPG (no client-side icon index needed)
            clientEvents: true,              // POST /api/playback/client-event accepts player diagnostics
            playbackTerminalStatus: true,    // GET /api/playback/:sessionId/terminal-status says whether a dead session was taken over
            guideCursor: true,               // /api/library/guide accepts &cursor= (keyset paging) and limit up to 500
            guideVersion: true,              // GET /api/library/guide/version — cheap "did anything change?" check
            logoCache: true,                 // library `logo` fields are /api/logo/<key>, fetched and cached server-side
            logoOnLight: true,               // #673: /api/logo/<key>?on=light, the version drawn for a light page
            // 0117 (C-A): library rows carry `number` (labels only; 0139 disabled number ordering).
            channelNumbers: true,
            // 0133 (C-G): library/guide and library/channels rows carry `health`
            // ("ok" | "flaky" | null) from the last 7 days' starts.
            channelHealth: true,
            // #265 (C-X): library/guide, /channels and /favourites rows carry `quality`
            // ('UHD' | 'FHD' | 'HD' | 'SD' | null) from the channel's name; C-I sport channels use the same rule.
            channelQuality: true,
            // 0146 (C-H): library/categories rows carry `sport`; admins mark them
            // with PUT /api/library/categories/sport.
            sportCategories: true,
            // 0148 (C-I): GET /api/sports/events lists sport events recognised per
            // programme, each with its channels best first.
            sportsEvents: true,
            // 1161: GET /api/sports/dashboard (C-O, opt-in) is retired, so this is false for the older builds that read it.
            sportsDashboard: false,
            // 0381 (D-39): GET /api/sports/front, whenever the score collector runs (unless ESPN fixtures are off).
            sportFront: lazyRequire('../services/sportsDashboard.mts').collectorEnabled(),
            // #21 (C-Z): GET /api/sports/front/banners, a banner per follow for the Sport front page (answers either way).
            sportFrontBanners: true,
            // #437 (C-AC): GET /api/sports/upcoming, coming games to the end of each followed season, paged (answers either way)
            sportUpcoming: true,
            guideCategories: true, // C-AB: per-account Guide categories: library/categories in the account order (?all=1), PUT /api/me/guide-categories, library/guide hidden=omit
            sportFollows: true, // 0391 (#193, C-U): per-account follows, /api/sports/follows and /catalog
            // 1.16.0 (C-U): follows and team rules carry ESPN team ids (teamIds, espnId); GET /api/sports/names/search
            sportTeamIds: true,
            // #21 (0340, C-P): GET /api/sports/pages/f1, whenever ESPN fixtures are on.
            sportPages: lazyRequire('../services/sportsFixtures.mts').enabled(),
            // #21 (0379, C-Q): the NFL page, on with the F1 page.
            sportPageNfl: lazyRequire('../services/sportsFixtures.mts').enabled(),
            // #21 (0383, C-S): the Cricket page, on with the other sport pages.
            sportPageCricket: lazyRequire('../services/sportsFixtures.mts').enabled(),
            // #21 (0388, C-T): the leagues GET /api/sports/pages/league/:league answers, by canonical name (an array, not a
            // boolean); empty when ESPN fixtures are off.
            sportPageLeagues: lazyRequire('../services/sportsFixtures.mts').enabled() ? [...lazyRequire('../services/sportPageLeague.mts').LEAGUES] : [],
            // 0428 (#197, C-V, D-43): GET /api/sports/pages/events?league=, the tennis, golf, UFC, IndyCar and NASCAR pages.
            sportPageEvents: lazyRequire('../services/sportsFixtures.mts').enabled(),
            // 0156: GET /api/recordings/scheduled?include=recent also lists schedules
            // that ended up missed or failed in the last 7 days, each with its status
            // and error - a missed/failed recording no longer simply disappears.
            scheduleHistory: true,
            // 0168 (C-K): GET /api/providers/reminders lists providers whose subscription
            // ends within 7 days (or has ended).
            providerReminders: true,
            // 0174 (C-J): a channel resolve answers `provider: { id, name, role, via,
            // failover }` - which provider it plays on, and whether it failed over.
            providers: true,
            // R12: POST /api/playback/warm exists; it does nothing since D-96. The Apple builds from 196 on count on the flag.
            warming: true,
            // R3: GET /api/recordings/:id/watch exists, and /api/recordings rows carry `watch_live`
            // (true while a segmented recording in progress can be played from the start).
            recordingWatchLive: true,
            // 1046: PUT /api/recordings/:id/position with `{ watched }` alone sets only the flag (the
            // stored position is kept); the Apple app's Watched / Unwatched uses it when listed.
            recordingWatchedFlag: true,
            // 1080/1083 (#329): POST /api/recordings/scheduled/:id/move takes `stableId` (resolved inside the move; 409 when
            // the channel is gone), refuses an airing already over, and a move onto where it already is writes nothing.
            // The Apple app moves a recording only when this is listed.
            recordingMoveStableId: true,
            // R5: GET/POST/PUT/DELETE /api/recordings/rules ("record my team", "record this series");
            // scheduled rows carry `rule_id`.
            recordingRules: true,
            recordGameRules: true, // 0466 (#234, C-M `game`): Record on a game not listed yet; C-R `recordWhenListed`
            livePause: true, // 0468 (#37): POST /api/playback/:id/pause keeps a paused live play's stream up to 30 min
            // R6: /api/recordings and /api/recordings/scheduled rows carry `image` (the programme's
            // artwork from the guide, /api/logo/<key>, or null).
            recordingArtwork: true,
            // 1.18.0 (C-M): POST /api/recordings/scheduled/:id/cancel, a cancel that never deletes (409 ended, 410 gone).
            recordingCancelOnly: true,
            // 1.18.0 (C-M): POST /api/recordings/scheduled/:id/choose/checked { beatenBy } (409 clashChanged, 410 gone).
            recordingChooseChecked: true,
            recordingThumbnails: true, // #378: GET /api/recordings/:id/thumbnails (sprite sheets for the scrubbing preview)
            librarySearch: true, // #57 (C-Y): GET /api/library/search
            alerts: true // C-AD: /api/alerts, the app's own alerts (its `available` says whether a push key is installed)
        },

        // R12: always off since D-96: nothing is started ahead.
        warmingEnabled: false,

        // What the server can produce, so a client knows what to ask for.
        comskipAvailable,

        playback: {
            strategies: ['direct', 'transcode'],
            segmentTypes: ['mpegts', 'fmp4'],
            hlsSegmentDuration: 4
        }
    });
}

router.get('/', async (req, res) => {
    try {
        await sendInfo(req, res);
    } catch (err) {
        // 0138: a client checks this before anything else, so it must get an
        // answer that identifies the server even when a feature check (a
        // settings or database read behind it) failed. Only the base flags: the web app then
        // turns the optional features off, which is the safe reading. The Apple app from build 196
        // assumes them on and tolerates a failure of each (CLIENT-CONTRACT Rules).
        console.error('[Info] failed:', (err as Error).message);
        if (res.headersSent) return;
        let build: { build?: string; display?: string } = {};
        let version: string | null = null;
        try { build = lazyRequire('../version.mts').default; } catch { /* identity unknown */ }
        try { version = lazyRequire('../../package.json').version; } catch { /* identity unknown */ }
        // #47 (AUD-APL-5): the flags that are always on stay (the Apple client refuses a server without library and
        // playbackResolve); every optional flag is absent, which the web app reads as off (the Apple app from 196 ignores that).
        res.json({ name: 'PigTV', version, build: build.build || null, display: build.display || null, apiVersion: API_VERSION, pairing: PAIRING,
            features: { library: true, playbackResolve: true, guide: true, devicePairing: true } });
    }
});

export default router;
