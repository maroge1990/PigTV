/**
 * The recordings folder's health (0157), split out of recordingEngine.js (audit, Dec 2026); the engine starts and
 * stops it and re-exports check/get as checkFolderHealthNow/getFolderHealth.
 */
const { checkRecordingsFolderAsync, refusalMessage } = require('./recordingsFolder');
const owners = require('./recordingOwners');

// ---------------------------------------------------------------------------
// Recordings folder health (0157)
//
// Checked at startup and every 15 minutes, independently of any recording
// being due - a broken share should be visible on the Status page long before
// the next scheduled recording tries to use it and fails. A warning is logged
// only when the state actually changes (never every 15 minutes for a folder
// that has been broken for days), plus one line when it recovers.
// ---------------------------------------------------------------------------

const FOLDER_HEALTH_INTERVAL_MS = 15 * 60 * 1000;
let folderHealthTimer = null;
let folderHealthState = null; // 'ok' | 'problem:<type>' | null (never checked yet)
let folderHealth = { ok: true, problem: null, freeBytes: null, totalBytes: null, root: null, checkedAt: null };

/** `getSettings` is the engine's own read (it also keeps the last settings for the engine). */
async function checkFolderHealthNow(getSettings) {
    const settings = await getSettings();
    const root = settings.recordingsPath || '/app/recordings';
    const minFreeGB = Number.isFinite(settings.minFreeSpaceGB) ? settings.minFreeSpaceGB : 10;
    const result = await checkRecordingsFolderAsync(root, minFreeGB); // #8
    const state = result.ok ? 'ok' : `problem:${result.problem}`;

    if (state !== folderHealthState) {
        if (result.ok) {
            if (folderHealthState !== null) console.log(`[Recordings] Recordings folder is reachable again: ${root}`);
        } else {
            console.warn(`[Recordings] ${refusalMessage(result, root, minFreeGB)}`);
        }
    }
    folderHealthState = state;
    folderHealth = { ...result, root, checkedAt: Date.now() };
    // #141: the share answers: files of deleted recordings it had not answered for go now.
    if (result.ok) owners.retryDeleted().catch(err => console.warn('[Recordings] Could not remove files of deleted recordings:', err.message));
    return folderHealth;
}

/** The last recordings-folder health check, for GET /api/status (0157). */
function getFolderHealth() {
    return folderHealth;
}

function start(getSettings) {
    const run = () => checkFolderHealthNow(getSettings).catch(err => console.warn('[Recordings] Folder health check failed:', err.message));
    run();
    if (folderHealthTimer) clearInterval(folderHealthTimer);
    folderHealthTimer = setInterval(run, FOLDER_HEALTH_INTERVAL_MS);
}

function stop() {
    if (folderHealthTimer) clearInterval(folderHealthTimer);
    folderHealthTimer = null;
}

module.exports = { check: checkFolderHealthNow, get: getFolderHealth, start, stop };
