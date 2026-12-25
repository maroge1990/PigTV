/**
 * When ESPN may be asked, and at which of its addresses. Its scoreboards answer at two hosts with the same paths and ids
 * (#531: some networks get HTTP 403 from the first); sportFetch.mts asks, and tells this what came back.
 *
 * - A 429 is a request to slow down: all of ESPN rests, whichever host said it. Another address is no way round it.
 * - A 5xx rests the host that gave it: 1 minute, doubling to 15, or as long as it asks. Those that come in while it rests
 *   (requests sent together) are the same failure (#538).
 * - The first host failing in any other way (a refusal, no connection, a page that is not JSON) is only passed over while
 *   the second answers, for the same growing time, then tried first again. The time keeps growing until it has gone QUIET_MS
 *   without failing (#538: one failing list among working ones). When neither answers nothing is marked: the fault may be
 *   this server's own connection.
 * - The second failing in such a way while the first rests is left alone as long: a caller waits and keeps what it holds, as
 *   with one address, instead of asking for everything where nothing answers.
 *
 * `observe` and `blocked` without a host speak of ESPN as a whole: what a caller with a fetch of its own (a test) can say.
 */
export const FIRST = 'site.api.espn.com', SECOND = 'site.web.api.espn.com';
const ALL = 'espn', MAX_MS = 15 * 60000, QUIET_MS = 30 * 60000;

interface Rest { until: number; failures: number }
const rests = new Map<string, Rest>();
// the first host, passed over for the second; `trying`: one request asks it again; `until` 0: it has answered since
let passed: Rest & { trying?: boolean; failedAt: number } = { until: 0, failures: 0, failedAt: 0 };

const waitFor = (failures: number): number => Math.min(MAX_MS, 60000 * 2 ** (failures - 1));
const until = (key: string): number => rests.get(key)?.until ?? 0;

/** When ESPN (or `host`) may next be asked; in the past when it may be now. */
const freeAt = (host?: string): number => Math.max(until(ALL), host ? until(host) : Math.min(until(FIRST), until(SECOND)));
/** No request may go to `host`; without one: to neither of the two. */
function blocked(now = Date.now(), host?: string): boolean { return now < freeAt(host); }
function retryAt(now = Date.now()): number | null { return blocked(now) ? freeAt() : null; }

function observe(status: number | undefined, retryAfter?: string | null, now = Date.now(), host?: string): void {
    if (status === 429 || status! >= 500) {
        const key = status === 429 || !host ? ALL : host;
        const failures = now < until(key) ? Math.max(1, rests.get(key)!.failures) : Math.min((rests.get(key)?.failures ?? 0) + 1, 5);
        const seconds = Number(retryAfter);
        const requested = retryAfter && Number.isFinite(seconds) ? seconds * 1000
            : retryAfter ? Math.max(0, Date.parse(retryAfter) - now) : 0;
        const cooldown = Math.min(MAX_MS, Math.max(waitFor(failures), Number.isFinite(requested) ? requested : 0));
        rests.set(key, { until: Math.max(until(key), now + cooldown), failures });
    } else if (status! >= 200 && status! < 300) {
        for (const key of host ? [ALL, host] : [ALL, FIRST, SECOND]) if (now >= until(key)) rests.delete(key);
    }
}

/**
 * The hosts to ask for a URL of `host`, in order. Only the first has another address. When it is due again after being
 * passed over, this one request tries it (for `timeoutMs`) and those meanwhile still go to the second.
 */
function hostsFor(host: string, now = Date.now(), timeoutMs = 0): string[] {
    if (host !== FIRST) return [host];
    if (now < passed.until) return [SECOND, FIRST];
    if (passed.until) passed = { ...passed, until: now + timeoutMs, trying: true };
    return [FIRST, SECOND];
}
/** The second host failed: while the first rests, there is nowhere to ask until that ends. */
function secondFailed(now = Date.now()): void {
    if (now < until(FIRST)) rests.set(SECOND, { until: Math.max(until(SECOND), until(FIRST)), failures: rests.get(SECOND)?.failures ?? 0 });
}
/** The second host answered what the first did not. -> true when that is news (for one line in the log). */
function passOver(now = Date.now()): boolean {
    if (now < passed.until && !passed.trying) return false;
    const quiet = !passed.until && now - passed.failedAt >= QUIET_MS; // answered since, and no failure for that long: a new one
    const failures = quiet ? 1 : Math.min(passed.failures + 1, 5);
    passed = { until: now + waitFor(failures), failures, failedAt: now };
    return failures === 1;
}
/** The first host answered, so it is asked first again. -> true when it had been passed over and has now been quiet. */
function firstAnswered(now = Date.now()): boolean {
    if (!passed.failures) return false;
    if (now - passed.failedAt < QUIET_MS) { passed = { until: 0, failures: passed.failures, failedAt: passed.failedAt }; return false; }
    passed = { until: 0, failures: 0, failedAt: 0 };
    return true;
}

function reset() { rests.clear(); passed = { until: 0, failures: 0, failedAt: 0 }; }
export {
    blocked, observe, retryAt, hostsFor, passOver, firstAnswered, secondFailed, reset
};
