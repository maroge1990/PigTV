// The order of these first imports is the start: the environment, the filter every log line goes through, the crash log,
// the check of the database's age, then the database. Each runs before the next one does. Node reads every import below
// first, so a file that is missing or does not parse ends the start with Node's own message, before the crash log is there.
import 'dotenv/config';
import './start/logFilter.mts';
import './start/crashGuard.mts';
import './start/databaseGuard.mts';
import './start/keepLogs.mts';
import './db.mts';

import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
// @ts-expect-error: the package has no types
import compression from 'compression';
import express, { type Request, type Response } from 'express';

import appRoot from './appRoot.mts';
import { requireAuth, streamAuth } from './auth.mts';
import { getDb, databasePath } from './db/sqlite.mts';
import version from './version.mts';

import * as alerts from './services/alerts.mts';
import * as channelHealth from './services/channelHealth.mts';
import { shouldCompress } from './services/compressionFilter.mts';
import * as crashLog from './services/crashLog.mts';
import * as dbBackup from './services/dbBackup.mts';
import * as deviceAuth from './services/deviceAuth.mts';
import * as hwDetect from './services/hwDetect.mts';
import * as ingest from './services/ingest.mts';
import * as logFiles from './services/logFiles.mts';
import * as loopDelay from './services/loopDelay.mts';
import * as mediaToolVersions from './services/mediaToolVersions.mts';
import * as providerAccounts from './services/providerAccounts.mts';
import * as recorderStart from './services/recorderStart.mts';
import * as recordingEngine from './services/recordingEngine.mts';
import * as serverErrors from './services/serverErrors.mts';
import { slowRequestLog } from './services/slowRequestLog.mts';
import * as sportTeamIds from './services/sportTeamIds.mts';
import * as sportsDashboard from './services/sportsDashboard.mts';
import * as sportsEvents from './services/sportsEvents.mts';
import * as sportsFixtures from './services/sportsFixtures.mts';
import syncService from './services/syncService.mts';
import * as transcodeSession from './services/transcodeSession.mts';

import alertsRoutes from './routes/alerts.mts';
import authRoutes from './routes/auth.mts';
import channelsRoutes from './routes/channels.mts';
import devicesRoutes from './routes/devices.mts';
import epgRoutes from './routes/epg.mts';
import favoritesRoutes from './routes/favorites.mts';
import infoRoutes from './routes/info.mts';
import libraryRoutes from './routes/library.mts';
import lineupRoutes from './routes/lineup.mts';
import linksRoutes from './routes/links.mts';
import logoRoutes from './routes/logo.mts';
import meRoutes from './routes/me.mts';
import playbackRoutes from './routes/playback.mts';
import providersRoutes from './routes/providers.mts';
import proxyRoutes from './routes/proxy.mts';
import recordingsRoutes from './routes/recordings.mts';
import settingsRoutes from './routes/settings.mts';
import sourcesRoutes from './routes/sources.mts';
import sportsRoutes from './routes/sports.mts';
import statusRoutes from './routes/status.mts';
import transcodeRoutes from './routes/transcode.mts';

const lazyRequire = createRequire(import.meta.url);

crashLog.countWith({ sessions: () => transcodeSession.getAllSessions().length, recordings: () => recordingEngine.listActive().length });
loopDelay.start(); // R16: event-loop lateness for the Status page

const app = express();
const PORT = process.env.PORT || 3000;

// Trust proxy headers (X-Forwarded-Proto, X-Forwarded-For, etc.)
// Required for correct protocol detection behind reverse proxies (nginx, Caddy, etc.)
app.set('trust proxy', true);
// Express 5 (0137) parses query strings with the 'simple' parser by default;
// keep Express 4's.
app.set('query parser', 'extended');

// Middleware
// Tokens ride in media URLs (?token=), so never let a browser pass the page URL
// on as a Referer to anything a page embeds or links to.
app.use((req, res, next) => { res.set('Referrer-Policy', 'no-referrer'); next(); });
// #362: one `slow request: <METHOD> <route pattern> ...` line per request over PIGTV_SLOW_REQUEST_MS (default 1000; 0 = off).
app.use(slowRequestLog());
// Gzip JSON and the small set of text asset types (0108). `filter` is an
// allow-list (server/services/compressionFilter.mts): HLS playlists/segments,
// recording media and anything requested with a Range header are never
// compressed, so those responses stay byte-identical. Placed before the
// routes and static files so both get it.
app.use(compression({ filter: shouldCompress }));

// The largest legitimate body is a bulk hide/show list of channel ids (a few
// hundred KB for a very large playlist); 50 MB was never needed and let any
// client make the server buffer and parse that much JSON.
app.use(express.json({ limit: '2mb' }));
// Express 5 (0137) leaves req.body undefined when a request has no JSON body
// (Express 4 set {}); the routes destructure it, so keep it an object.
app.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });

// Authentication is by bearer token (server/auth.mts) and there is no cookie session: only signing in with a password
// keeps anything (services/webSignIn.mts), so nothing grows with requests that carry none.

// HTML is always revalidated so a redeploy's new page (and the new ?v= script
// URLs inside it) reaches the browser without a hard reload. Scripts and CSS
// carry ?v= versions and may cache as before (0125).
const noCacheHtml = (res: Response, filePath: string): void => {
    if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache');
};
const { PUBLIC_DIR } = appRoot;
app.use(express.static(PUBLIC_DIR, { setHeaders: noCacheHtml }));

// FFMPEG Configuration (optional - for transcoding support)
// Priority: 1. System FFmpeg (better Docker DNS support), 2. ffmpeg-static npm package

function findFFmpeg() {
    // Try system FFmpeg first (better Docker compatibility)
    try {
        execSync('ffmpeg -version', { stdio: 'ignore' });
        console.log('FFmpeg binary configured at: ffmpeg (system)');
        return 'ffmpeg';
    } catch (e) {
        // System FFmpeg not found, try ffmpeg-static
    }

    // Try ffmpeg-static npm package
    try {
        const ffmpegPath = lazyRequire('ffmpeg-static');
        console.log('FFmpeg binary configured at:', ffmpegPath);
        return ffmpegPath;
    } catch (err) {
        console.warn('FFmpeg not available - playback and recording will be disabled.');
        console.warn('Install FFmpeg via your package manager or npm install ffmpeg-static');
        return null;
    }
}

function findFFprobe() {
    // Try system ffprobe first
    try {
        execSync('ffprobe -version', { stdio: 'ignore' });
        console.log('FFprobe binary configured at: ffprobe (system)');
        return 'ffprobe';
    } catch (e) {
        // Not found in system
    }

    // Try @ffprobe-installer/ffprobe package
    try {
        const ffprobePath = lazyRequire('@ffprobe-installer/ffprobe').path;
        if (ffprobePath) {
            console.log('FFprobe binary configured at:', ffprobePath);
            return ffprobePath;
        }
    } catch (err) {
        // Package not available
    }

    console.warn('FFprobe not available - auto transcode will fallback to always transcode');
    return null;
}

app.locals.ffmpegPath = findFFmpeg();
app.locals.ffprobePath = findFFprobe();
app.locals.mediaTools = mediaToolVersions.inspect({ ffmpeg: app.locals.ffmpegPath, ffprobe: app.locals.ffprobePath });
for (const tool of ['ffmpeg', 'ffprobe']) {
    const info = app.locals.mediaTools[tool];
    console.log(`[MediaTools] ${tool} ${info.version || 'unknown/unavailable'} (${info.origin})`);
    if (info.origin === 'bundled') console.warn(`[MediaTools] ${tool} uses a bundled fallback; it may differ from the tested system release`);
}
if (app.locals.mediaTools.mismatch) console.warn('[MediaTools] ffmpeg/ffprobe versions do not match');

// Graceful shutdown: give any in-progress recordings a chance to close their
// file cleanly before the process is killed. (The plugin loader that used to
// share this handler, and the services map it was handed, went in 0122.)
process.on('SIGTERM', async () => {
    console.log('SIGTERM received, stopping active recordings...');
    recorderStart.stop();
    try { sportsEvents.shutdown(); } catch (err) { /* best-effort */ }
    try { sportsDashboard.stop(); } catch (err) { /* best-effort */ }
    try {
        await recordingEngine.stopAllActive(undefined, { forRestart: true }); // 0490: in-progress ones resume at the next start
    } catch (err) {
        console.error('Error stopping active recordings:', (err as Error).message);
    }
    try { ingest.closeAll('shutdown'); } catch (err) { /* best-effort (Wave 5) */ }
    try { deviceAuth.flushPending(); } catch (err) { /* best-effort: last seen kept in memory (#273) */ }
    await logFiles.drain(); // the last lines, without ever waiting long for the disk
    process.exit(0);
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/sources', sourcesRoutes);
app.use('/api/providers', providersRoutes); // C-K: licence reminders (0168)
// Stream endpoints accept a token in the query string, because media players
// cannot send headers. Always enforced (R01): there is no setting to turn it off.

// P0-3: a handful of routes change state or spend real resources (hide every
// channel) yet were reachable with no token at all. Gate them independently of
// streamAuth, which governs the media endpoints below and is itself always on.
//   requireAuth - header JWT; callers here always send an Authorization header
// (/api/probe and /api/subtitle, which ran ffprobe/ffmpeg against a caller's URL
// for the movie/series page, went with it in 0122.)

app.use('/api/proxy', streamAuth, proxyRoutes);
app.use('/api/channels', requireAuth, channelsRoutes);
app.use('/api/favorites', favoritesRoutes);
app.use('/api/transcode', streamAuth, transcodeRoutes);
app.use('/api/playback', playbackRoutes);
app.use('/api/devices', devicesRoutes);
app.use('/api/library', libraryRoutes);
app.use('/api/alerts', alertsRoutes); // C-AD
app.use('/api/me', meRoutes); // C-AB: the account's Guide categories
app.use('/api/lineup', lineupRoutes);
app.use('/api/epg', epgRoutes); // admin: EPG matching (0134)
app.use('/api/links', linksRoutes); // admin: backup links (0171)
app.use('/api/status', statusRoutes); // admin (0124)
app.use('/api/sports', sportsRoutes); // C-I: sport events (0148), EPG categories (0147)
app.use('/api/info', infoRoutes);
// Unauthenticated: an <img> tag cannot send a bearer header, and the route
// itself is not an open proxy (see routes/logo.mts's header comment).
app.use('/api/logo', logoRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/recordings', streamAuth, recordingsRoutes);

// Version endpoint. Returns the full build identity (version, build number,
// commit, builtAt, display) from the single source of truth in version.mts, so
// the webapp badge and any client can tell exactly which build they are
// talking to. Unauthenticated on purpose - a client checks this before it has
// a token, and nothing here is sensitive.
app.get('/api/version', (req, res) => {
    res.json(version);
});

// Readiness for the container HEALTHCHECK (R17) and anything else that wants to
// know whether PigTV is up. Unauthenticated, so it says only yes/no: no paths,
// versions or counts. `recordingsFolder` is the engine's last periodic check
// held in memory; reading it never touches the (possibly SMB) share, so a hung
// mount cannot make the health check hang. A bad recordings folder is reported
// but does not fail the response: the app still serves TV, and restarting the
// container would not fix a share, so only a dead database returns 503.
app.get('/api/health', (req, res) => {
    let db = false;
    try { db = getDb().prepare('SELECT 1').get() !== undefined; } catch { /* reported below */ }
    let recordingsFolder = null; // null: not checked yet
    try {
        const h = recordingEngine.getFolderHealth();
        if (h && h.checkedAt) recordingsFolder = !!h.ok;
    } catch { /* leave it null */ }
    res.set('Cache-Control', 'no-store');
    res.status(db ? 200 : 503).json({ ok: db, db, recordingsFolder, recorder: recorderStart.state().running });
});

// An unknown /api path is an error, not the web app. Without this, a mistyped or
// missing endpoint fell through to the SPA fallback below and answered 200 with
// index.html, which a client can only report as a baffling JSON decode failure.
// The query string is left out of the reply: it can carry a token.
app.use('/api', (req, res) => {
    res.status(404).json({
        error: 'No such API endpoint',
        endpoint: `${req.method} ${req.originalUrl.split('?')[0]}`.slice(0, 200)
    });
});

// #511: a script or stylesheet that isn't there is missing, not the web app: answered with index.html, the browser saw a
// syntax error instead of a load error, and the start-up check never heard of it.
app.use(['/js', '/css'], (req, res) => {
    res.status(404).type('text').send('Not found');
});

// SPA fallback - serve index.html for all non-API routes
// Express 5 path syntax (0137): a named wildcard, where Express 4 took '*'.
app.get('/{*splat}', (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Error handling
// Review of 0898: one line of allow-listed fields (services/serverErrors.mts), never the error itself: a body that did not
// parse carries the raw request (a sign-in's password) on it.
app.use(serverErrors.errorHandler);

app.listen(PORT, async (err) => {
    // Express 5 (0137) hands a listen failure (e.g. the port in use) to this
    // callback instead of throwing it; stop as Express 4's crash did, rather than
    // carrying on with no server.
    if (err) {
        console.error(`Could not listen on port ${PORT}:`, (err as Error).message);
        process.exit(1);
    }
    console.log(`PigTV server running on http://localhost:${PORT}`);
    try { deviceAuth.pruneExpired(); } catch (err) { console.warn('Old pairing codes not cleared:', (err as Error).message); }
    crashLog.noteStartup(); // #44: one line when this start follows a crash

    // Nothing in transcode-cache can belong to this process yet - sweep
    // whatever a previous run (crash or restart mid-session) left behind
    // before anything else runs.
    try {
        await transcodeSession.sweepOrphanedCache();
    } catch (err) {
        console.warn('Transcode cache sweep failed:', (err as Error).message);
    }

    // 0133 (C-G): channel health keeps 30 days of start attempts; pruned now and daily.
    try {
        channelHealth.startPruneTimer();
    } catch (err) {
        console.warn('Channel health prune failed:', (err as Error).message);
    }

    // 0159: the sport event list is rebuilt in the background (an EPG sync landing,
    // a follow-list change, and this 5-minute-aligned timer), never inline on a
    // request - a synchronous build on 1,000 channels can take over a second, and
    // the event loop it would block also serves live HLS segments.
    // R09: the build itself runs on a worker thread (services/sportsEventsWorker.mts), so
    // it no longer blocks that loop at all.
    try {
        sportsEvents.startBackgroundRebuilds();
    } catch (err) {
        console.warn('Sport event background rebuilds failed to start:', (err as Error).message);
    }

    // 0161: ESPN fixtures (real kickoff/session times for sportsClassify.resolveLive's ESPN
    // rule), refreshed every 30 minutes and after an EPG sync - never inline on a request.
    // PIGTV_SPORT_FIXTURES=0 turns this off completely (services/sportsFixtures.mts).
    try {
        sportsFixtures.startBackgroundRefresh();
    } catch (err) {
        console.warn('Sport fixtures background refresh failed to start:', (err as Error).message);
    }

    try { sportsDashboard.start(); }
    catch { console.warn('Sports dashboard collection could not start'); }

    // 1.16.0: ESPN team ids beside the names of older follows and team rules (idempotent, every start; never throws).
    setTimeout(() => { sportTeamIds.migrate().catch(() => {}); }, 30 * 1000).unref?.();

    // Bring up the parts that must not wait.
    //
    // These used to sit behind the sync in one sequential block, so a stale
    // EPG source — several hundred thousand programmes to parse — delayed
    // hardware detection and the DVR scheduler by many minutes. A recording
    // due to start in that window was simply missed.
    setTimeout(async () => {
        try {
            await hwDetect.detect();
        } catch (err) {
            console.warn('Hardware detection failed:', (err as Error).message);
        }

        recorderStart.start(() => recordingEngine.init({ ffmpegPath: app.locals.ffmpegPath, ffprobePath: app.locals.ffprobePath }));
    }, 2000);

    // R12: a database copy once a day (the first check 5 min after start). #43: not while a play (a viewer's session:
    // nobody watches a standby) or a recording is active, for at most 6 h.
    try {
        dbBackup.startNightly(databasePath(), {
            busy: () => syncService.isSyncingAny(),
            active: () => transcodeSession.getAllSessions().some(x => !x.standby)
                || recordingEngine.listActive().length > 0
        });
    } catch (err) {
        console.warn('Nightly database backups failed to start:', (err as Error).message);
    }

    // 0168: provider account info (expiry, connection limit) 30 s after startup, then every 6 h.
    try {
        providerAccounts.startTimers();
    } catch (err) {
        console.warn('Provider account refresh failed to start:', (err as Error).message);
    }

    // App alerts, once a minute: nothing at all until a push key is installed and a device has registered.
    try {
        alerts.start();
    } catch (err) {
        console.warn('App alerts failed to start:', (err as Error).message);
    }

    // Sync runs independently and may take a long time on a stale EPG source.
    setTimeout(() => {
        Promise.resolve()
            .then(() => syncService.syncIfStale())
            .catch(console.error)
            .finally(() => syncService.startSyncTimer().catch(console.error));
    }, 5000);
});
