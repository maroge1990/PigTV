import { inspect, format } from 'node:util';
import { redact, stripUrls } from '../redact.mts';
import { maskSecrets } from '../services/secretMask.mts';
import { keep, keeping } from '../services/logFiles.mts';

// Every line the server logs goes through here, so a log call that forgets redact() still prints nothing it should not. Its
// own module, so index.mts (and each worker thread, which has a console of its own) can have it done before the next
// import is run. A line for a problem loses its addresses altogether and anything that looks like a credential; an ordinary
// one keeps its addresses, without a login. A bare host name (no scheme) is only known to the call that logs it: pass it to
// stripUrls() there.

const MAX_CAUSES = 3;

/** An error as its stack, its code and what caused it. Its other fields (a failed start's argument list) are left out. */
function describe(err: Error, depth = 0): string {
    const { code, cause } = err as NodeJS.ErrnoException;
    const inner = err instanceof AggregateError ? err.errors[0] : cause;
    let text = String(err.stack || err);
    if (code !== undefined && !text.includes(String(code))) text += ` [${String(code)}]`;
    if (inner instanceof Error && depth < MAX_CAUSES) text += `\n  caused by: ${describe(inner, depth + 1)}`;
    return text;
}

/** A value with every error in it described, so that inspect() never prints an error's own fields. */
function plain(value: unknown, depth = 0): unknown {
    if (value instanceof Error) return describe(value);
    if (!value || typeof value !== 'object' || depth > 3) return value;
    if (Array.isArray(value)) return value.map(v => plain(v, depth + 1));
    if (Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v, depth + 1)]));
}

/** The arguments of one console call as the text to print. */
export function lineOf(args: unknown[], problem: boolean): string {
    const parts = args.map(a => { const v = plain(a); return v && typeof v === 'object' ? inspect(v) : v; });
    const text = typeof args[0] === 'string' ? format(...parts) : format('%s', ...parts);
    return problem ? maskSecrets(stripUrls(text)) : redact(text);
}

// A failed lookup or connection names its host with no scheme around it: the kept copy loses that too.
const NAMED_HOST = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|resolve hostname) [\w.-]*[a-z][\w-]*\.[\w.-]+(:\d+)?/gi;
/** A printed line as it is kept for 30 days: an ordinary line loses its addresses there too. */
const keptLine = (line: string, problem: boolean): string => (problem ? line : maskSecrets(stripUrls(line))).replace(NAMED_HOST, '$1 [host]');

for (const [level, problem] of [['log', false], ['info', false], ['debug', false], ['warn', true], ['error', true]] as const) {
    const print = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
        if (!args.length) return print();
        let line: string;
        try { line = lineOf(args, problem); } catch { line = '[a line that could not be written]'; }
        print('%s', line);
        if (keeping()) { try { keep(keptLine(line, problem)); } catch { /* printed already */ } }
    };
}
