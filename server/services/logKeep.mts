/**
 * What of a logged line is kept for 30 days (services/logFiles.mts). Stricter than the console, which goes with the next update:
 * only the first line of what was said, an error as its name, code and place in our own code, never an object's contents, and
 * no raw tool output. What is left loses every address, login and token, and the providers' own values wherever they stand.
 */
import { redact, stripUrls } from '../redact.mts';
import { maskSecrets } from './secretMask.mts';

// ffmpeg's own output arrives cut into pieces where it likes, so half an address can stand alone: not kept. Its last lines
// are logged again, whole, when a play fails.
const RAW_OUTPUT = /^\[FFmpeg [^\]]*\] /;
const MAX_LINE = 2000;

/** Percent-encoded text read as written, so that an encoded address is seen for what it is. */
function decoded(text: string): string {
    for (let i = 0; i < 2; i++) text = text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return text;
}
const firstLine = (text: string): string => decoded(text).split(/[\r\n]/, 1)[0]!.slice(0, MAX_LINE);

/** An error's name and code, and where in this server it was thrown. Its message can quote anything. */
function named(err: Error): string {
    const { code } = err as NodeJS.ErrnoException;
    const at = String(err.stack || '').split('\n').find(l => /^\s+at .*[\\/]server[\\/]/.test(l));
    const place = at ? /([\w.-]+\.mts:\d+)/.exec(at)?.[1] : null;
    return [String(err.name || 'Error').replace(/\W/g, '').slice(0, 40), typeof code === 'string' || typeof code === 'number' ? String(code).replace(/[^\w-]/g, '').slice(0, 40) : '',
        place ? `at ${place}` : ''].filter(Boolean).join(' ');
}

function part(value: unknown): string {
    if (value instanceof Error) return named(value);
    if (typeof value === 'string') return firstLine(value);
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '[details not kept]';
}

/** A host or address with no scheme in front: names with a dot that are not this server's files, and IPv6. */
const FILE_END = /\.(mts|mjs|js|json|jsonl|log|mp4|mkv|ts|m3u8?|db|gz|xml|jpg|jpeg|png|svg|conf|tmp|part|csv|html|css|txt|sh|md|so|webmanifest)$/i;
const NAMED_HOST = /(?<![\w./@-])(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)+(?:xn--[a-z0-9-]+|[a-z]{2,24})(?![\w-])(?::\d+)?/gi;
const IPV6 = /\[?(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?:%\w+)?(?![\w:])\]?(?::\d+)?/gi;
const LOGIN = /((?<![\w-])["']?(?:user(?:name)?|login)["']?\s*[:=]\s*)("[^"]*"?|'[^']*'?|[^\s,;&}\]]+)/gi;

export function scrub(text: string, secrets: readonly string[] = []): string {
    let out = maskSecrets(stripUrls(text)).replace(LOGIN, '$1***');
    // Longest first, so a value that holds another goes whole.
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        if (secret.length >= 3) out = out.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), () => '***');
    }
    return redact(out)
        .replace(IPV6, m => (/::|[a-f]|(:[^:]*){5}/i.test(m) ? '[host]' : m))
        .replace(NAMED_HOST, m => (FILE_END.test(m.replace(/:\d+$/, '')) ? m : '[host]'));
}

/** One console call as it may be kept, or null for one that is not. The providers' own values are taken out by the writer. */
export function keptText(args: unknown[]): string | null {
    const [first] = args;
    if (typeof first === 'string' && RAW_OUTPUT.test(first)) return null;
    let rest = args.slice(1);
    let text = part(first);
    // %s and friends, filled with values already made safe
    if (typeof first === 'string') text = text.replace(/%[sdifoOj]/g, mark => (rest.length ? part(rest.shift()) : mark));
    else rest = args.slice(1);
    return scrub([text, ...rest.map(part)].join(' '));
}

/** The values of the providers that must not be kept, from their stored settings. */
export function providerValues(sources: unknown[]): string[] {
    const values = new Set<string>();
    for (const source of sources) {
        if (!source || typeof source !== 'object') continue;
        for (const [key, value] of Object.entries(source)) {
            if (typeof value !== 'string' || !value) continue;
            if (/^(username|password)$/i.test(key)) values.add(value);
            if (!/url/i.test(key)) continue;
            try {
                const url = new URL(value);
                for (const v of [url.hostname, url.username, url.password, url.searchParams.get('username'), url.searchParams.get('password')]) if (v) values.add(decoded(v));
            } catch { /* not an address */ }
        }
    }
    return [...values].filter(v => v !== 'localhost');
}
