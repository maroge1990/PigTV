/**
 * What ffmpeg's last lines say about why it ended: a provider's refusal or network fault, or this server's own full disk.
 * Shared by playback and recording.
 */

import { MESSAGES as FAILURE_TEXT } from './playbackErrors.mts';

/** Why ffmpeg could not open the provider's stream. */
export interface InputFailure { status: string; retryable: boolean; message: string }

/**
 * Why ffmpeg could not open the provider's stream, from the tail of its stderr,
 * as { status, retryable, message } - or null when the tail shows none of the
 * failures below, and the caller keeps its generic error.
 *
 * `message` goes to the client as the resolve error, so it is built only from
 * fixed text and the HTTP status (digits, or ffmpeg's own "4XX"/"5XX" class):
 * never the URL, which carries the provider credentials, nor ffmpeg's wording.
 *
 * ffmpeg's texts (libavutil/error.c): "Server returned 400 Bad Request",
 * "401 Unauthorized (authorization failed)", "403 Forbidden (access denied)",
 * "404 Not Found", "4XX Client Error, but not one of 40{0,1,3,4}", "5XX Server
 * Error reply"; newer builds add e.g. "429 Too Many Requests". The latest match
 * wins, so after a retry the second attempt's reason is the one reported.
 */
function classifyInputFailure(lines: unknown): InputFailure | null {
    if (!Array.isArray(lines)) return null;
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = String(lines[i]);
        const http = /Server returned ([45](?:\d\d|XX))\b/i.exec(line);
        if (http) {
            const status = http[1]!.toLowerCase();
            // 0118 (C-B): every text starts with one of the client's allowed prefixes
            // (services/playbackErrors.mts).
            if (status === '404') {
                return { status, retryable: false, message: FAILURE_TEXT.notFound() };
            }
            if (status.startsWith('5')) {
                return { status, retryable: true, message: FAILURE_TEXT.serverError(status) };
            }
            return { status, retryable: true, message: FAILURE_TEXT.refused(status) };
        }
        if (/Connection refused/i.test(line)) {
            return { status: 'refused', retryable: false, message: FAILURE_TEXT.connectionRefused() };
        }
    }
    return null;
}

// 0174: what else in ffmpeg's last words means the provider (or the network to
// it) failed, beyond classifyInputFailure's HTTP statuses and refused connections.
// 0191: "Stream ends prematurely" too - the provider closing a live response mid-play.
const NETWORK_FAILURE_RE = /Stream ends prematurely|Connection timed out|Operation timed out|Connection reset by peer|Network is unreachable|No route to host|Failed to resolve hostname|Name or service not known|Input\/output error|I\/O error|Invalid data found when processing input|End of file/i;

/**
 * #38: ffmpeg could not write its output because the local disk (the transcode tmpfs, appdata) is full. Never the
 * provider's fault: a session or recording ending so must not quarantine its channel or count toward its breaker.
 */
function localDiskFull(lines: unknown): boolean {
    return Array.isArray(lines) && lines.some(line => /No space left on device|Disk quota exceeded/i.test(String(line)));
}

/**
 * True when ffmpeg's stderr tail says the input failed for a provider reason
 * (multi-provider failover, 0174): an HTTP 4xx/5xx or refused connection
 * (classifyInputFailure), or a network error reading the stream. False for
 * everything else - an encoder, GPU or argument error is not the provider's.
 */
function providerFailureIn(lines: unknown): boolean {
    if (!Array.isArray(lines)) return false;
    if (localDiskFull(lines)) return false; // #38: the I/O errors beside it are the disk's
    if (classifyInputFailure(lines)) return true;
    return lines.some(line => NETWORK_FAILURE_RE.test(String(line)));
}

export { classifyInputFailure, localDiskFull, providerFailureIn };
