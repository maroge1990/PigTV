/**
 * The last few plays, for the admin status page (0124, roadmap W2.2).
 *
 * A small in-memory ring buffer - the last MAX_EVENTS play-start, play-end and
 * failure events - fed from three places:
 *   - POST /api/playback/client-event (play-start with its first-picture time,
 *     play-end, and the player's media-error / start-timeout reports),
 *   - playbackStrategy.resolve(), which notes how each start was served (cold:
 *     probed now; warm: probe cached in memory; profile: stored channel profile),
 *   - the resolve route, which knows the channel and records a failed start with
 *     the client-safe reason (never a URL; see playbackErrors.mts).
 * A client's play-start carries no channel, so it inherits what that owner last
 * resolved. Nothing here is persisted: a restart starts an empty list, which is
 * fine for "what just happened".
 */

const MAX_EVENTS = 50;
const MAX_OWNERS = 200;

/** An event as a caller reports it; what is stored is cleaned (record). */
export interface EventIn {
    type?: string; owner?: string | null | undefined; channel?: string | null | undefined; start?: string | null | undefined;
    strategy?: string | null | undefined; videoMode?: string | null | undefined; firstPictureSec?: unknown; resolveSec?: unknown;
    zapSec?: unknown; watchedSec?: unknown; stalls?: unknown; reason?: unknown; origin?: unknown; phases?: object | null | undefined;
    provider?: string | null | undefined;
}
export interface PlaybackEvent {
    at: number; type: string | undefined; owner: string | null; channel: string | null; start: string | null; strategy: string | null;
    videoMode: string | null; firstPictureSec: number | null; resolveSec: number | null; zapSec: number | null; watchedSec: number | null;
    stalls: number | null; reason: string | null; origin: string | null; phases: Record<string, number> | null; provider: string | null;
}
/** What an owner last resolved: the strategy and the route each add their part. */
export interface LastResolve {
    channel?: string | null | undefined; start?: string | null | undefined; strategy?: string | null | undefined; videoMode?: string | null | undefined;
    provider?: string | null | undefined; at?: number;
}
const events: PlaybackEvent[] = [];
const lastResolve = new Map<string, LastResolve>(); // owner -> { channel, start, strategy, videoMode, at }

// Anything URL-shaped is removed from what is stored, whatever the caller passed.
const URLISH = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const clean = (v: unknown, max = 200): string | null => (v === null || v === undefined ? null
    : String(v).replace(URLISH, '[url removed]').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max));
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function record(event: EventIn): void {
    events.push({
        at: Date.now(),
        type: event.type,
        owner: clean(event.owner, 60),
        channel: clean(event.channel, 120),
        start: clean(event.start, 12),
        strategy: clean(event.strategy, 20),
        videoMode: clean(event.videoMode, 10),
        firstPictureSec: num(event.firstPictureSec),
        resolveSec: num(event.resolveSec),
        zapSec: num(event.zapSec), // #36 (0908): the press to the first picture (play-start only)
        watchedSec: num(event.watchedSec),
        stalls: num(event.stalls),
        reason: clean(event.reason, 200),
        origin: clean(event.origin, 24), // 0384: where in the app a play started (play-start only)
        // #36 (0487): the play-start's phases in seconds since the press (startPhases.clean), or null
        phases: event.phases && typeof event.phases === 'object'
            ? Object.fromEntries(Object.entries(event.phases).filter(([k, v]) => /^[a-z]{1,12}$/.test(k) && num(v) != null))
            : null,
        // 0174: the provider's name (never a URL); play-start/end inherit the owner's last resolve's.
        provider: clean(event.provider, 60)
    });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

/** What `owner` last resolved; merged, so the strategy and the route can each add their part. */
function noteResolve(owner: string | null | undefined, info: LastResolve): void {
    const key = owner || 'unknown';
    const prior = lastResolve.get(key) || {};
    lastResolve.delete(key); // re-inserted last: the Map's order is the eviction order
    lastResolve.set(key, { ...prior, ...info, at: Date.now() });
    while (lastResolve.size > MAX_OWNERS) lastResolve.delete(lastResolve.keys().next().value!);
}

function lastResolveFor(owner: string | null | undefined): LastResolve | null {
    return lastResolve.get(owner || 'unknown') || null;
}

/** Newest first. */
function recent(): PlaybackEvent[] {
    return events.slice().reverse();
}

function reset(): void {
    events.length = 0;
    lastResolve.clear();
}

export { record, noteResolve, lastResolveFor, recent, reset, MAX_EVENTS };
