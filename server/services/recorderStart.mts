/**
 * Starting the recorder until it has started (#653).
 *
 * It needs a database it can write to. At the first start of a new build the database may still have a change to make, and
 * a full disk or another program holding the file stops that: tried once, the recorder then never ran, every booking was
 * missed, and nothing said so. Now it is tried again until it runs, and the health check and Status say while it does not.
 */
import { finishOpening, withShortWait } from '../db/sqlite.mts';

const RETRY_MS = 30 * 1000;
/** A start that goes on failing is said again in the log this often. */
const REPEAT_MS = 10 * 60 * 1000;

/** `running` null: not tried yet. `since`: when it first failed; `reason`: a fixed sentence, never the error's own words. */
interface RecorderState { running: boolean | null; since: number | null; reason: string | null }
let now: RecorderState = { running: null, since: null, reason: null };
let timer: NodeJS.Timeout | null = null;

function reasonOf(err: unknown): string {
    const code = String((err as { code?: unknown } | null)?.code ?? '');
    if (code.startsWith('SQLITE_FULL')) return 'The server’s disk is full.';
    if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) return 'Another program is using the database.';
    return 'The recorder could not start.';
}

/** `init` starts the recorder, and throws when it could not. Resolves nothing: `state()` says how it went. */
export function start(init: () => unknown, { retryMs = RETRY_MS }: { retryMs?: number } = {}): void {
    stop();
    now = { running: null, since: null, reason: null };
    let said = 0;
    const attempt = (first: boolean): void => {
        timer = null;
        const run = (): void => { finishOpening(); init(); };
        try {
            // a later try holds up whatever plays while it waits for the database, so it waits only a moment
            if (first) run(); else withShortWait(run);
            if (now.since !== null) console.log(`[Recordings] The recorder is running after ${Math.round((Date.now() - now.since) / 1000)} s of trying`);
            now = { running: true, since: null, reason: null };
        } catch (err) {
            now = { running: false, since: now.since ?? Date.now(), reason: reasonOf(err) };
            if (!said || Date.now() - said >= REPEAT_MS) {
                said = Date.now();
                console.error(`[Recordings] The recorder is NOT running, so nothing records: ${(err as Error).message}. Trying again every ${Math.round(retryMs / 1000)} s`);
            }
            timer = setTimeout(attempt, retryMs, false);
        }
    };
    attempt(true);
}

export function stop(): void {
    if (timer) clearTimeout(timer);
    timer = null;
}

export const state = (): Readonly<RecorderState> => now;
