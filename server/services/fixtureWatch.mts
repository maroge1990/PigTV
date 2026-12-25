/**
 * #458 (Mark, 22 Dec 2026): the official fixtures say which games are real, so while they cannot be read a recording
 * rule books from the season as last stored (seasonStore.mts), never from the guide alone: a game moved or added since is
 * missed. An outage is told after a day, once more as critical after three days (Mark, 23 Dec 2026: "a critical
 * issue that requires a server change"), and when it is over (notify.mts: the Settings webhook, at most hourly each).
 *
 * The score collector reports each pass: the leagues it wants and when it last had an answer about the days ahead.
 * Only leagues an enabled recording rule records from are worth a message.
 */
import { createRequire } from 'node:module';
import * as sqlite from '../db/sqlite.mts';
import * as fixtureBackup from './fixtureBackup.mts';

const lazyRequire = createRequire(import.meta.url);

const HOUR = 3600e3;
/** Shorter spells mend themselves and cost nothing: most games are stored days ahead. With many competitions followed a healthy server can take 11 hours between two whole answers. */
export const WARN_AFTER_MS = 24 * HOUR, CRITICAL_AFTER_MS = 72 * HOUR;
/** Leagues of one outage fail minutes apart: those nearly due join the first message. */
const JOIN_MS = HOUR;
/** A server that was off for days has an old last read: it must have tried for this long itself. */
const TRIED_MS = HOUR;
const CHECK_EVERY_MS = 10 * 60e3;

interface Row { league: string; read_at: number; warned_at: number | null; answered: number }
interface Sent { sent: boolean; skipped?: string }
type Send = (event: string, notice: { title: string; message: string; key: string; now: number; retryMs?: number }) => Promise<Sent>;

const triedSince = new Map<string, number>(); // league -> since when this run has asked for it
let checkedAt = -Infinity;
let checking: Promise<void> | null = null;

const rows = (): Row[] => sqlite.getDb().prepare<[], Row>('SELECT * FROM sport_fixture_reads ORDER BY league').all();

function names(leagues: string[]): string {
    if (leagues.length > 4) return `${leagues.slice(0, 3).join(', ')} and ${leagues.length - 3} more`;
    return leagues.length > 1 ? `${leagues.slice(0, -1).join(', ')} and ${leagues.at(-1)}` : leagues[0]!;
}

/** One collector pass: `reads` holds every league it wants, with the time of its last answer (null: none held). */
function note(reads: Map<string, number | null>, now: number): Promise<void> {
    const db = sqlite.getDb(), held = new Map(rows().map(r => [r.league, r]));
    for (const league of held.keys()) if (!reads.has(league)) db.prepare('DELETE FROM sport_fixture_reads WHERE league = ?').run(league);
    for (const league of triedSince.keys()) if (!reads.has(league)) triedSince.delete(league);
    for (const [league, at] of reads) {
        if (!triedSince.has(league)) triedSince.set(league, now);
        const row = held.get(league);
        if (!row) db.prepare('INSERT INTO sport_fixture_reads (league, read_at, answered) VALUES (?, ?, ?)').run(league, at ?? now, at === null ? 0 : 1);
        else if (at !== null && (!row.answered || at - row.read_at >= CHECK_EVERY_MS)) db.prepare('UPDATE sport_fixture_reads SET read_at = ?, answered = 1 WHERE league = ?').run(at, league);
    }
    if (checking) return checking;
    if (now - checkedAt < CHECK_EVERY_MS) return Promise.resolve();
    checkedAt = now;
    checking = check(now).finally(() => backup(now)).finally(() => { checking = null; });
    return checking;
}

/** #532: the second lists, for the competitions silent as long as the first notice waits (and tried for by this run). */
async function backup(now: number): Promise<void> {
    const all = rows(), silent = all.filter(r => now - (triedSince.get(r.league) ?? now) >= TRIED_MS && now - r.read_at >= WARN_AFTER_MS);
    try {
        await fixtureBackup.look(all.map(r => r.league), new Set(silent.map(r => r.league)), () => lazyRequire('./recordingRules.mts').recordingLeagues(), now);
    } catch (err) { console.warn('[Sports] the second fixture lists were not used:', (err as Error).message); }
}

async function check(now: number, send: Send = lazyRequire('./notify.mts').send): Promise<void> {
    const all = rows(), mark = sqlite.getDb().prepare('UPDATE sport_fixture_reads SET warned_at = ? WHERE league = ?');
    const back = all.filter(r => r.warned_at !== null && r.read_at > r.warned_at).map(r => r.league);
    if (back.length) {
        const res = await send('fixtures-back', { key: 'fixtures-back', now, retryMs: HOUR, title: 'PigTV: sport fixtures are back',
            message: `PigTV can read the official fixtures for ${names(back)} again. Recording rules have the current times.` });
        // no address any more: nobody to tell. Anything else that was not sent is tried again.
        if (res.sent || res.skipped === 'no webhook') for (const league of back) mark.run(null, league);
    }
    // not told yet of an outage this long
    const untold = (after: number): Row[] => all.filter(r => now - (triedSince.get(r.league) ?? now) >= TRIED_MS && now - r.read_at >= after - JOIN_MS
        && (r.warned_at === null || r.warned_at - r.read_at < after - JOIN_MS));
    const due = (list: Row[], after: number): boolean => list.some(r => now - r.read_at >= after);
    if (!due(untold(WARN_AFTER_MS), WARN_AFTER_MS) && !due(untold(CRITICAL_AFTER_MS), CRITICAL_AFTER_MS)) return;
    const recorded: Set<string> = lazyRequire('./recordingRules.mts').recordingLeagues();
    const of = (after: number): Row[] => untold(after).filter(r => recorded.has(r.league));
    const critical = due(of(CRITICAL_AFTER_MS), CRITICAL_AFTER_MS), late = of(critical ? CRITICAL_AFTER_MS : WARN_AFTER_MS);
    if (!critical && !due(late, WARN_AFTER_MS)) return;
    const hours = Math.round((now - Math.min(...late.map(r => r.read_at))) / HOUR);
    const leagues = late.map(r => r.league);
    let second: string[] = [];
    try { second = fixtureBackup.covered(leagues, now); } catch { /* only a sentence of the notice */ }
    const res = await send('fixtures-stale', { key: critical ? 'fixtures-critical' : 'fixtures-stale', now, retryMs: HOUR, title: `${critical ? 'CRITICAL: ' : ''}PigTV: sport fixtures can't be read`,
        message: `${critical ? 'Critical: ' : ''}PigTV has not been able to read the official fixtures for ${names(leagues)} for ${hours} hours. `
            + (late.every(r => !r.answered) ? 'They have never been read, so recording rules record none of their games until they are.'
                : 'Recording rules go by the fixtures as last stored: a game moved or added since then will be missed.')
            + (second.length ? ` A second fixture list is still read for ${names(second)}: a stored game it moves is followed once the guide shows it.` : '')
            + (critical ? ' An outage this long probably needs a change to the server.' : '') });
    // The outage may be this server's own connection: a notice that did not get out is tried again (at most hourly).
    if (res.sent) for (const league of leagues) mark.run(now, league);
}

function _reset(): void { triedSince.clear(); checkedAt = -Infinity; checking = null; }

export { note, _reset };
