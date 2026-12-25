/**
 * The Express error handler (server/index.mts, last middleware).
 *
 * Review of 0898 (high): it logged the whole error. A JSON body that does not parse reaches it with the raw body on
 * `err.body` and quoted in `err.message`, so a sign-in's password went to stdout. Now one fixed line
 * with allow-listed fields only: the error's name, `type` (body-parser's kind, e.g. entity.parse.failed), status, a short
 * `code`, and the route pattern. Never the body, the message, headers, the URL or the query.
 *
 * #655: a request that could not be read is answered as one (400 or 413, a fixed sentence); it was a 500, as a fault here is.
 */
import type { NextFunction, Request, Response } from 'express';
import { routePattern } from './slowRequestLog.mts';

const short = (v: unknown, max: number): string => String(v).replace(/[^\w.:@/-]/g, '?').slice(0, max);

/** The fields an error may carry here (body-parser's and Node's); anything can be thrown. */
interface Thrown { name?: unknown; type?: unknown; status?: unknown; statusCode?: unknown; code?: unknown }

export function describe(thrown: unknown, req?: Request): string {
    const err = thrown as Thrown | null | undefined;
    const parts = [`name=${short(err && err.name ? err.name : typeof err, 40)}`];
    if (err && typeof err.type === 'string') parts.push(`type=${short(err.type, 40)}`);
    const status = err && (err.status || err.statusCode);
    if (Number.isInteger(status)) parts.push(`status=${status}`);
    if (err && (typeof err.code === 'string' || Number.isInteger(err.code))) parts.push(`code=${short(err.code, 32)}`);
    parts.push(`route=${req ? `${short(req.method || '?', 8)} ${routePattern(req)}` : '?'}`);
    return parts.join(' ');
}

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
    console.error(`Server error: ${describe(err, req)}`);
    if (res.headersSent) return next(err);
    // Only what reading the request itself gave: body-parser's errors carry a `type`, an address that does not decode is a
    // URIError. A file that could not be sent has a 4xx status as well, and is no fault of the request.
    const { type, status } = (err || {}) as Thrown;
    if (type === 'entity.too.large') return void res.status(413).json({ error: 'That request is too large.' });
    if (err instanceof URIError || (typeof type === 'string' && Number(status) >= 400 && Number(status) < 500)) return void res.status(400).json({ error: 'That request could not be read.' });
    res.status(500).json({ error: 'Internal server error' });
}
