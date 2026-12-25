/**
 * The recordings folder's health (0157), split out of recordingEngine.mts (audit, Dec 2026); the engine starts and
 * stops it and re-exports check/get as checkFolderHealthNow/getFolderHealth.
 */
import { checkRecordingsFolderAsync, refusalMessage } from './recordingsFolder.mts';
import * as owners from './recordingOwners.mts';
import { getFreeSpaceGB } from './recordingMedia.mts';
import { workRoot } from './recordingEpochs.mts';
import type { FolderCheck } from './recordingsFolder.mts';
import type { Settings } from '../db.mts';

export interface FolderHealth extends FolderCheck { root: string | null; checkedAt: number | null }
type GetSettings = () => Promise<Settings>;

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
let folderHealthTimer: NodeJS.Timeout | null = null;
let folderHealthState: string | null = null; // 'ok' | 'problem:<type>' | null (never checked yet)
let folderHealth: FolderHealth = { ok: true, problem: null, freeBytes: null, totalBytes: null, root: null, checkedAt: null };

/** The free space (GB) a recordings folder must have; a saved value that is not a number is the default. */
const minFreeGBOf = (settings: Settings): number => (Number.isFinite(settings.minFreeSpaceGB) ? settings.minFreeSpaceGB : 10);

/** Whether appdata has the room a recording needs to start. */
function hasRoom(settings: Settings): boolean {
    const min = minFreeGBOf(settings), free = min > 0 ? getFreeSpaceGB(workRoot()) : null;
    return free === null || free >= min;
}

async function checkFolderHealthNow(getSettings: GetSettings): Promise<FolderHealth> {
    const settings = await getSettings();
    const root = settings.recordingsPath || '/app/recordings';
    const minFreeGB = minFreeGBOf(settings);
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
    if (result.ok) owners.retryDeleted().catch((err: Error) => console.warn('[Recordings] Could not remove files of deleted recordings:', err.message));
    return folderHealth;
}

/** The last recordings-folder health check, for GET /api/status (0157). */
function getFolderHealth(): FolderHealth {
    return folderHealth;
}

function start(getSettings: GetSettings): void {
    const run = () => checkFolderHealthNow(getSettings).catch((err: Error) => console.warn('[Recordings] Folder health check failed:', err.message));
    run();
    if (folderHealthTimer) clearInterval(folderHealthTimer);
    folderHealthTimer = setInterval(run, FOLDER_HEALTH_INTERVAL_MS);
}

function stop(): void {
    if (folderHealthTimer) clearInterval(folderHealthTimer);
    folderHealthTimer = null;
}

export {
    minFreeGBOf, hasRoom, checkFolderHealthNow as check, getFolderHealth as get, start, stop
};
