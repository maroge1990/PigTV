import path from 'node:path';

/**
 * The one anchor for every place the server keeps data, work files, caches and secrets (restructure plan 3.3, R2-H2).
 *
 * Modules used to find data/ by counting their own folder's steps up from __dirname, so moving a file to another
 * depth would have moved its data with it, silently: a fresh empty database, a new signing key (every session signed
 * out), and a recordings work root that no longer matches the work_dir the engine stored in the database. Every such
 * root is now a constant here, derived from this file's place alone, and this file stays directly in server/
 * (test/app-root.test.js holds it there and checks every root resolves to exactly what it did before).
 *
 * In the image APP_ROOT is /app, so DATA_DIR is /app/data (the appdata mount). The values are path.join of the same
 * parts the modules used, so each resolves to the identical string (the recordings work root is stored in the DB).
 * A test sandbox that copies server/ to <dir>/server gets <dir> as its root, as before.
 */
const APP_ROOT = path.join(import.meta.dirname, '..');
const DATA_DIR = path.join(APP_ROOT, 'data');

/**
 * The live HLS cache: transcode-cache/ under the WORKING directory, as it always was (the image's 2 GB tmpfs is
 * /app/transcode-cache and WORKDIR is /app, which is also APP_ROOT). Kept on the working directory on purpose: tests
 * chdir into a scratch folder so their sessions' segments and orphan sweeps stay out of the checkout. Read when
 * transcodeSession loads, as before.
 */
const transcodeCacheDir = (): string => path.join(process.cwd(), 'transcode-cache');

export default Object.freeze({
    transcodeCacheDir,
    APP_ROOT,
    DATA_DIR,
    PUBLIC_DIR: path.join(APP_ROOT, 'public'),
    DB_FILE: path.join(DATA_DIR, 'content.db'),
    AUTH_SECRET_FILE: path.join(DATA_DIR, 'auth-secret'),
    PUSH_KEY_DIR: path.join(DATA_DIR, 'push'),
    CRASH_LOG_FILE: path.join(DATA_DIR, 'crashes.jsonl'),
    LOGS_DIR: path.join(DATA_DIR, 'logs'),
    LOGOS_DIR: path.join(DATA_DIR, 'logos'),
    RECORDINGS_WORK_DIR: path.join(DATA_DIR, 'recordings-work'),
    RECORDING_THUMBS_DIR: path.join(DATA_DIR, 'recording-thumbs'),
});
