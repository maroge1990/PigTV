/**
 * What a failed resolve tells the viewer (0118, roadmap A1.3, contract C-B).
 *
 * The Apple client shows a resolve `error` verbatim only when it starts with
 * one of ALLOWED_PREFIXES and contains no "://"; anything else becomes its
 * generic message. So every provider/channel failure the server can return from
 * POST /api/playback/resolve is one of the fixed sentences below, and
 * clientSafe() removes any URL from whatever else reaches the route's catch.
 *
 * The sentences never contain a URL or ffmpeg/ffprobe's own words. What ffmpeg
 * actually said stays in the server log (redacted), for diagnosis.
 */

const ALLOWED_PREFIXES = [
    'The provider refused this channel',
    'The provider did not respond',
    'This channel is not available'
];

/** A resolve's error: what it was, and what the caller may do about it. */
export interface PlaybackError extends Error {
    /** the HTTP status to answer with */
    status?: number;
    /** the provider's doing: the next candidate may be tried */
    providerReason?: boolean;
    /** #332: the provider sent its placeholder */
    placeholder?: boolean;
    /** the viewer asked for something else meanwhile */
    superseded?: boolean;
}

const MESSAGES = {
    // ffmpeg/ffprobe: "Server returned 4xx" other than 404 (0113 wording, unchanged).
    refused: (status: number | string) => `The provider refused this channel (HTTP ${status}). It may be offline, or still releasing the previous stream; try again in a few seconds.`,
    // ... 5xx
    serverError: (status: number | string) => `The provider refused this channel (HTTP ${status}): its server had a problem. Try again in a few seconds.`,
    // ... 404
    notFound: () => 'This channel is not available from the provider (HTTP 404). It may be offline or have moved; a playlist sync may help.',
    // TCP "Connection refused".
    connectionRefused: () => 'The provider did not respond (connection refused). Its server may be down; try again shortly.',
    // No first segment within the deadline, and ffmpeg said nothing more specific.
    timeout: () => 'The provider did not respond in time. The channel may be offline; try again in a few seconds.',
    // ffmpeg ended before a first segment, and said nothing more specific.
    couldNotOpen: () => 'This channel is not available right now: its stream could not be opened. Try again in a few seconds.',
    // ffprobe failed without a recognisable reason.
    couldNotRead: () => 'This channel is not available right now: its stream could not be read. Try again in a few seconds.',
    // The channel (or its source) is not in the playlist (streamUrlForChannel's 404).
    notInPlaylist: () => 'This channel is not available. It may have been removed from the playlist; a playlist sync may help.',
    // The playlist row has no stream address (streamUrlForChannel's 422).
    noStreamUrl: () => 'This channel is not available: the playlist has no stream address for it.',
    // #332: the provider sends its placeholder (a still slate), not the channel, and no other copy could play it.
    placeholder: () => 'This channel is not available right now: nothing is on this stream at the moment.'
};

/** #332: the resolve's error when the provider sends its placeholder (a provider reason: the next candidate is tried). */
function placeholderError(): PlaybackError {
    return Object.assign(new Error(MESSAGES.placeholder()), { status: 503, providerReason: true, placeholder: true });
}

// Any scheme://... run, however it was redacted.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi;

/** A message with every URL replaced; the last line of defence for the resolve route. */
function clientSafe(message: unknown): string {
    return String(message == null ? '' : message).replace(URL_RE, '(address hidden)');
}

export { ALLOWED_PREFIXES, MESSAGES, clientSafe, placeholderError };
