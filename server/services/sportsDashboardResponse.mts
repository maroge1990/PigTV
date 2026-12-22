/** Dashboard projection never falls back onto the serving/HLS loop. One read-only worker, bounded queue. */
import { Worker } from 'node:worker_threads';
import * as sqlite from '../db/sqlite.mts';

/** A dashboard job for the worker: the events as cached JSON bytes, and buildDashboard's options. */
export interface JobOptions { eventsBody: Uint8Array | string; options: Record<string, unknown> }
type Raw = any; // the worker's answer: buildDashboard's result, structured-cloned
interface Job { id: number; options: JobOptions; resolve(value: Raw): void; reject(error: Error): void; timer?: NodeJS.Timeout }
let worker: Worker | null = null, active: Job | null = null, sequence = 0;
const queued: Job[] = [];
const JOB_TIMEOUT_MS = 10000;
function failAll(): void {
    const error = new Error('Sports dashboard worker unavailable');
    if (active) { clearTimeout(active.timer); active.reject(error); } active = null;
    for (const item of queued.splice(0)) item.reject(error);
}
function dispatch(): void {
    if (active || !queued.length) return;
    if (!worker) {
        const w = new Worker(new URL(import.meta.resolve('./sportsDashboardWorker.mts')), {
            workerData: { databasePath: sqlite.databasePath(), pigtvReadOnlyDb: true }
        });
        worker = w;
        w.on('message', message => {
            if (worker !== w || !active || message.id !== active.id) return;
            const job = active; clearTimeout(job.timer); active = null;
            if (message.error) job.reject(new Error('Could not build sports dashboard'));
            else job.resolve(message.response);
            w.unref(); dispatch();
        });
        w.on('error', () => { if (worker === w) { worker = null; failAll(); w.terminate(); } });
        w.on('exit', () => { if (worker === w) { worker = null; failAll(); } });
    }
    active = queued.shift()!; worker!.ref();
    const job = active, w = worker!;
    job.timer = setTimeout(() => {
        if (active !== job || worker !== w) return;
        active = null; worker = null;
        job.reject(new Error('Sports dashboard job timed out'));
        w.terminate(); dispatch();
    }, JOB_TIMEOUT_MS);
    job.timer.unref?.();
    try { w.postMessage({ id: job.id, ...job.options }); }
    catch { failAll(); w.unref(); }
}
function response(options: JobOptions): Promise<Raw> {
    if (queued.length + Number(Boolean(active)) >= 8) return Promise.reject(new Error('Sports dashboard busy'));
    // Keep the events as cached JSON bytes: parsing and joining happen on the worker too.
    return new Promise<Raw>((resolve, reject) => { queued.push({ id: ++sequence, options, resolve, reject }); dispatch(); });
}
function close(): void {
    const old = worker; worker = null; failAll();
    if (old) old.terminate();
}
/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { response };
const responseExport = (...args: Parameters<typeof response>) => stubs.response(...args);
export {
    responseExport as response, close
};
