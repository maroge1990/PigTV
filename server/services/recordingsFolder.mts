/**
 * Recordings folder health (0157).
 *
 * Background: a live test found a schedule marked failed with "Only 0.0 GB
 * free at /app/recordings, below the 10 GB minimum" - the true cause was a
 * stale Docker bind of an Unraid SMB share, which showed up as a 1 MB tmpfs
 * inside the container. The free-space check alone was technically correct
 * but useless for diagnosis: a genuinely full 10 TB volume and an unmounted
 * share both "have too little free space", and only one of them is a config
 * problem rather than "record less". This module tells them apart, and also
 * catches a folder that exists but cannot be written to (a read-only bind)
 * and one that does not exist at all (a typo'd path, or a share that is not
 * mounted yet).
 *
 * Kept pure-ish and dependency-free (fs only) so it can run from recordingEngine's
 * startup/periodic health check, from the settings route's validation of a new
 * recordingsPath, and from tests, without pulling in the rest of the engine.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as shareFs from './shareFs.mts';
import type { ShareError, Space } from './shareFs.mts';

export type FolderProblem = 'missing' | 'not-writable' | 'tiny' | 'low-space' | 'unresponsive';
export interface FolderCheck { ok: boolean; problem: FolderProblem | null; freeBytes: number | null; totalBytes: number | null }
export type PathCheck = { ok: true } | { ok: false; reason: string };
/** The file calls a folder check makes: the shared share helper's, or a helper of its own (shareFs.withOwnHelper). */
export interface FolderIo {
    exists(file: string): Promise<boolean>; statfs(file: string): Promise<Space | null>; writeProbe(file: string): Promise<boolean>;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

// A filesystem this small is almost certainly not the real recordings volume:
// an unmounted network share's mount point, or a Docker tmpfs standing in for
// a bind that never took, both read back as a tiny (often 1 MB) filesystem
// rather than as "missing" - fs.existsSync is true, statfs just reports a
// filesystem too small to hold anything.
const TINY_FS_BYTES = 1 * GB;

/**
 * Is `dir` reachable and writable, and does it look like the real recordings
 * volume rather than an unmounted share's empty mount point?
 *
 * -> { ok, problem, freeBytes, totalBytes }, problem one of:
 *   'missing'       dir does not exist
 *   'not-writable'  dir exists but a probe file could not be written and removed
 *   'tiny'          the filesystem's total size is under 1 GB (almost certainly
 *                   an unmounted network share or a Docker tmpfs stand-in)
 *   'low-space'     free space is below `minFreeGB`, or there was none for the probe file
 *   null            ok is true
 *
 * Never throws: every failure becomes a problem in the result, because this is
 * read by both a periodic background check and a request-time validator, and
 * neither wants a try/catch of its own.
 */
function checkRecordingsFolder(dir: string | null | undefined, minFreeGB = 10): FolderCheck {
    if (!dir || !fs.existsSync(dir)) {
        return { ok: false, problem: 'missing', freeBytes: null, totalBytes: null };
    }

    let freeBytes: number | null = null;
    let totalBytes: number | null = null;
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(dir);
            freeBytes = st.bavail * st.bsize;
            totalBytes = st.blocks * st.bsize;
        }
    } catch (e) {
        // Left null; a platform or Node build that cannot report it skips the
        // checks that need it rather than treating that as failure.
    }

    const probe = path.join(dir, `.pigtv-write-test-${process.pid}-${Date.now()}`);
    let full = false;
    try {
        fs.writeFileSync(probe, 'pigtv');
        fs.unlinkSync(probe);
    } catch (e) {
        try { fs.unlinkSync(probe); } catch (gone) { /* never made */ }
        full = isDiskFull(e);
        if (!full) return { ok: false, problem: 'not-writable', freeBytes, totalBytes };
    }

    if (totalBytes !== null && totalBytes < TINY_FS_BYTES) {
        return { ok: false, problem: 'tiny', freeBytes, totalBytes };
    }

    if (full || (freeBytes !== null && minFreeGB > 0 && freeBytes < minFreeGB * GB)) {
        return { ok: false, problem: 'low-space', freeBytes, totalBytes };
    }

    return { ok: true, problem: null, freeBytes, totalBytes };
}

const isDiskFull = (err: unknown): boolean => ['ENOSPC', 'EDQUOT'].includes((err as NodeJS.ErrnoException)?.code || '');
async function writeTest(dir: string, share: FolderIo): Promise<'ok' | 'full' | 'refused'> {
    try { return (await share.writeProbe(dir)) ? 'ok' : 'refused'; } catch (e) {
        if (isDiskFull(e)) return 'full';
        throw e;
    }
}

/**
 * #8: checkRecordingsFolder() through shareFs (a child process with a deadline), for every path that runs while the
 * server is streaming: a hung share answers 'unresponsive' instead of blocking the event loop.
 */
async function checkRecordingsFolderAsync(dir: string | null | undefined, minFreeGB = 10, share: FolderIo = shareFs): Promise<FolderCheck> {
    try {
        if (!dir || !(await share.exists(dir))) return { ok: false, problem: 'missing', freeBytes: null, totalBytes: null };
        let freeBytes: number | null = null;
        let totalBytes: number | null = null;
        try {
            const st = await share.statfs(dir);
            if (st) ({ freeBytes, totalBytes } = st);
        } catch (e) {
            if ((e as ShareError).code === 'SHARE_UNRESPONSIVE') throw e;
        }
        const written = await writeTest(dir, share);
        if (written === 'refused') return { ok: false, problem: 'not-writable', freeBytes, totalBytes };
        if (totalBytes !== null && totalBytes < TINY_FS_BYTES) return { ok: false, problem: 'tiny', freeBytes, totalBytes };
        if (written === 'full' || (freeBytes !== null && minFreeGB > 0 && freeBytes < minFreeGB * GB)) return { ok: false, problem: 'low-space', freeBytes, totalBytes };
        return { ok: true, problem: null, freeBytes, totalBytes };
    } catch (e) {
        return { ok: false, problem: (e as ShareError).code === 'SHARE_UNRESPONSIVE' ? 'unresponsive' : 'missing', freeBytes: null, totalBytes: null };
    }
}

/**
 * (Bounded: a share that does not answer rejects with SHARE_UNRESPONSIVE.)
 * True when `dir`'s filesystem is under 1 GB in total: an unmounted share's mount
 * point (Unraid keeps /mnt/remotes on a 1 MB tmpfs), not a real recordings volume.
 * False when it can't be told (no statfs), so an unknown never blocks recording.
 */
async function onTinyFilesystem(dir: string, share: Pick<FolderIo, 'statfs'> = shareFs): Promise<boolean> {
    try {
        const st = await share.statfs(dir);
        return st ? st.totalBytes < TINY_FS_BYTES : false;
    } catch (e) {
        if ((e as ShareError).code === 'SHARE_UNRESPONSIVE') throw e;
        return false;
    }
}

/** "1.0 MB" / "9.5 GB" / "an unknown amount", for a plain-language reason. */
function formatBytes(bytes: number | null | undefined): string {
    if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'an unknown amount';
    const gb = bytes / GB;
    if (gb >= 1) return `${gb.toFixed(1)} GB`;
    return `${(bytes / MB).toFixed(1)} MB`;
}

/**
 * The plain-language reason a recording was refused, or that the Status page's
 * banner should show, for a checkRecordingsFolder() result that is not ok.
 * `tiny` gets its own wording (B.4): it is the case that actually happened live
 * (a 1 MB tmpfs behind a stale Docker bind) and the one most worth spelling out,
 * since "10 GB minimum" alone reads like "record less", not "check your mount".
 */
function refusalMessage(check: Pick<FolderCheck, 'problem' | 'freeBytes'>, dir: string, minFreeGB: number): string {
    if (check.problem === 'missing') {
        return `The recordings folder does not exist: ${dir}`;
    }
    if (check.problem === 'unresponsive') {
        return `The recordings folder is not responding: ${dir}. Is the network share's server up?`;
    }
    if (check.problem === 'not-writable') {
        return `The recordings folder is not writable: ${dir}`;
    }
    if (check.problem === 'tiny') {
        return `The recordings folder isn't reachable: only ${formatBytes(check.freeBytes)} free at ${dir}. Is the network share connected?`;
    }
    if (check.problem === 'low-space') {
        if (aboveMinimum(check, minFreeGB)) return `The recordings folder is full: ${dir}`;
        return `Only ${formatBytes(check.freeBytes)} free at ${dir}, below the ${minFreeGB} GB minimum`;
    }
    return `The recordings folder is not usable: ${dir}`;
}

/** Why a due recording waits when appdata cannot take it: the same words each time, so the row changes once. */
const APPDATA_WAIT = 'Appdata ';
/** Full by its own word, though the free space it reports is above the minimum (no room for another file or folder, a quota). */
const aboveMinimum = (check: Pick<FolderCheck, 'freeBytes'>, minFreeGB: number): boolean => check.freeBytes !== null && check.freeBytes >= minFreeGB * GB;
function appdataWait(check: Pick<FolderCheck, 'problem' | 'freeBytes'>, minFreeGB: number): string {
    if (check.problem !== 'low-space') return `${APPDATA_WAIT}cannot be written to.`;
    return APPDATA_WAIT + (minFreeGB > 0 && !aboveMinimum(check, minFreeGB) ? `has less than ${minFreeGB} GB free.` : 'is full.');
}

/**
 * Validates a `recordingsPath` an admin is about to save (settings route, B.5).
 * Deliberately more lenient than checkRecordingsFolder(): a path that does not
 * exist YET is fine as long as its parent does, because getRecordingsRoot()
 * below creates exactly that folder on first use - refusing here would reject
 * the normal case (choosing a not-yet-created subfolder), not just typos and
 * unmounted shares.
 * -> { ok } or { ok: false, reason }. Its file calls go through a share helper of their own (shareFs.withOwnHelper: a
 * typed path may be a hung share, and the settings route answers from a request handler; M2, review of 0568: never
 * behind the shared helper, which may be stuck on the old share): a path that does not answer within the deadline is
 * refused as not responding. `share`: another set of calls (tests).
 */
async function validateRecordingsPathSetting(dir: string | null | undefined, share: FolderIo | null = null): Promise<PathCheck> {
    if (!dir) return { ok: true };
    try {
        return share ? await validatePath(dir, share) : await shareFs.withOwnHelper((io) => validatePath(dir, io), { path: dir });
    } catch (e) {
        if ((e as ShareError).code !== 'SHARE_UNRESPONSIVE') throw e;
        return { ok: false, reason: `The recordings folder is not responding: ${dir}. Is the network share's server up?` };
    }
}

async function validatePath(dir: string, share: FolderIo): Promise<PathCheck> {
    // 0167: a relative path ("fake") resolves against the server's own working
    // folder, whose parent always exists, so it passed every check below.
    if (!path.isAbsolute(dir)) {
        return { ok: false, reason: `The recordings folder must be a full path starting with /, for example /app/recordings/SERVER01_Video/Recordings (got "${dir}")` };
    }
    if (await share.exists(dir)) {
        const written = await writeTest(dir, share);
        if (written !== 'ok') {
            return { ok: false, reason: `The recordings folder is ${written === 'full' ? 'full' : 'not writable'}: ${dir}` };
        }
        if (await onTinyFilesystem(dir, share)) {
            return { ok: false, reason: `The recordings folder isn't on a real volume (under 1 GB in total): ${dir}. Is the network share connected?` };
        }
        return { ok: true };
    }
    const parent = path.dirname(dir);
    if (!(await share.exists(parent))) {
        return { ok: false, reason: `The recordings folder does not exist, and neither does its parent (${parent}). Is the share mounted?` };
    }
    // The folder would be created inside a disconnected share's empty mount point.
    if (await onTinyFilesystem(parent, share)) {
        return { ok: false, reason: `The recordings folder does not exist, and its parent isn't on a real volume (under 1 GB in total): ${parent}. Is the network share connected?` };
    }
    return { ok: true };
}

export {
    checkRecordingsFolder, checkRecordingsFolderAsync, refusalMessage, isDiskFull, appdataWait, APPDATA_WAIT, formatBytes, validateRecordingsPathSetting,
    onTinyFilesystem, TINY_FS_BYTES, GB, MB
};
