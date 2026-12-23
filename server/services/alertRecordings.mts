/**
 * App alerts about recordings (C-AD, release 1): one is ready to play, one failed, was missed or was cut short, two clash.
 *
 * Read from the schedules once a minute, never from inside the recorder, so nothing here can hold up a recording. An alert
 * hangs on its schedule: a recording's own row can be thrown away and made again while it starts (#549), and a row that
 * is gone was deleted, which is no news. What it says is made from fixed sentences and a safe name: never a score, how long
 * a recording is (extra time), a picture, a channel, a provider or an error's own text.
 */
import * as db from '../db.mts';
import * as sqlite from '../db/sqlite.mts';
import * as recordingsDb from '../db/recordingsDb.mts';
import type { RecordingRow, ScheduledRow } from '../db/recordingsDb.mts';
import * as officialGames from './officialGames.mts';
import { cap, hidesScores, safeTitle, several, stageOnly, tidy } from './alertWords.mts';
import { holds } from './recordingSchedules.mts';
import { recordingWindow } from './recordingWindow.mts';
import type { Fact, Kind, Listeners, Words } from './alerts.mts';

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** As far back as Recordings itself shows a failed or missed one. */
const LOOK_BACK_MS = 7 * DAY;
/** Older than this when first seen (a server that was off for days): in Recordings, not worth an alert. */
const NEWS_MS = 2 * DAY;
/** A finished recording normally becomes playable in minutes; one whose preparation hangs is announced all the same: Play tries again. */
const PREPARE_MS = 45 * MIN;
/** A booking made by hand this lately: the app said it clashes as it was made. */
const JUST_BOOKED_MS = 10 * MIN;
const MERGE_MS = 30 * MIN;

type Outcome = 'ready' | 'cut' | 'failed' | 'missed' | 'pending' | 'silent';
type Rows = { schedule: ScheduledRow; parts: RecordingRow[] };

const RESTARTED = 'Server restarted while this recording was in progress.';
const playable = (r: RecordingRow, now: number): boolean => r.native_status === 'ready' || now - (r.ended_at ?? 0) > PREPARE_MS;

/** What became of a schedule that is over. `pending`: not known yet. `silent`: nothing to tell (someone deleted it). */
function outcomeOf({ schedule: s, parts }: Rows, now: number): Outcome {
    if (s.status === 'missed') return 'missed';
    if (s.status === 'failed') {
        if (/it was deleted$/.test(s.error ?? '')) return 'silent';
        // what a restart broke off is failed at once, and its part finished (or not) after
        if (s.error !== RESTARTED) return 'failed';
        return parts.some(r => r.status === 'recording') ? 'pending' : parts.some(r => r.status === 'completed') ? 'cut' : 'failed';
    }
    if (s.status !== 'completed') return 'pending';
    if (!parts.length) return 'silent';
    if (parts.some(r => r.status === 'recording')) return 'pending'; // its file is still being made
    const kept = parts.filter(r => r.status === 'completed');
    if (!kept.length) return 'failed';
    if ((s.error ?? '').startsWith('Stopped early') || kept.some(r => r.error === RESTARTED)) return 'cut';
    return kept.every(r => playable(r, now)) ? 'ready' : 'pending';
}

function rowsOf(id: number): Rows | null {
    const schedule = recordingsDb.scheduled.getById(id);
    return schedule ? { schedule, parts: recordingsDb.recordings.listBySchedule(id) } : null;
}

// ---- what a recording is called
const gameIdOf = ({ schedule: s, parts }: Rows): string | null => s.sport_game_id ?? parts.find(r => r.sport_game_id)?.sport_game_id ?? null;
/** Booked by a rule that records sport (or one that is gone): its title is a match's, joined to a fixture or not. */
function bySportRule(s: ScheduledRow): boolean {
    if (!s.rule_id) return false;
    try { return Boolean(!sqlite.getDb().prepare("SELECT 1 FROM recording_rules WHERE id = ? AND kind = 'series'").get(s.rule_id)); } catch { return true; }
}
/**
 * A game by its two sides, never by a listing's title (it can carry the result), and with scores hidden only by its stage
 * when it is a finals game or may be one. Anything else by its title, if that is safe; with scores hidden not even then: no list of
 * words tells a result ("Lions claim the flag") from a drama's name, and nothing kept with a booking says that it is not sport.
 */
function nameOf(rows: Rows, userId: string): string {
    const s = rows.schedule, gameId = gameIdOf(rows), hidden = hidesScores(userId);
    if (!gameId) return hidden || bySportRule(s) ? 'your recording' : safeTitle(s.title, 'your recording');
    try {
        const only = stageOnly(officialGames.game(gameId), hidden);
        if (only) return only;
        const row = sqlite.getDb().prepare<[string], { teams: string }>('SELECT teams FROM sport_game_teams WHERE game_id = ?').get(gameId);
        const teams = (row ? JSON.parse(row.teams) : []) as { name?: unknown }[];
        if (teams.length === 2 && teams.every(t => typeof t.name === 'string' && t.name)) return tidy(teams.map(t => t.name).join(' v '));
    } catch { /* no fixtures */ }
    return 'your game';
}
const quoted = (rows: Rows, userId: string): string => { const name = nameOf(rows, userId); return name.startsWith('your ') ? name : `“${name}”`; };

/** Whose it is: who booked it, or admins when nobody did. Asked again as an alert is sent: an admin may be one no more. */
const isFor = (s: ScheduledRow, userId: string, admin: boolean): boolean => (s.created_by === null || s.created_by === undefined ? admin : String(s.created_by) === userId);

// ---- the kinds
/** `game`: its alert takes the place of that game's own ("starting soon") on the device. */
interface Item { schedule: number; other?: number; game?: string }
const about = (kind: string, rows: Rows[]): Words['about'] => {
    if (rows.length !== 1) return { kind, count: rows.length };
    const last = rows[0]!.parts.filter(r => r.status === 'completed')[0];
    return { kind, scheduleId: rows[0]!.schedule.id, ...(last ? { recordingId: last.id } : {}) };
};
const found = (items: Item[]): Rows[] => items.map(i => rowsOf(i.schedule)).filter(r => r !== null);

/** On screen now, or seen: a position is saved every few seconds while a recording plays, on any of the account's devices. */
function seenBy(userId: string, parts: RecordingRow[], now: number): boolean {
    return parts.some(r => {
        const p = recordingsDb.recordings.getPosition(r.id, userId);
        return Boolean(p && (p.watched || now - p.updated_at < 5 * MIN));
    });
}

const ready: Kind<Item> = {
    id: 'recordingReady', group: 'recordings', adminOnly: false, mergeMs: MERGE_MS, category: 'RECORDING_READY',
    still({ schedule }, userId, now, admin) {
        const rows = rowsOf(schedule);
        return Boolean(rows && isFor(rows.schedule, userId, admin) && ['ready', 'pending'].includes(outcomeOf(rows, now)) && rows.parts.some(r => r.status === 'completed') && !seenBy(userId, rows.parts, now));
    },
    words(items, userId) {
        const rows = found(items);
        return rows.length === 1
            ? { title: 'Recording ready', body: cap(`${quoted(rows[0]!, userId)} is ready to play.`), about: about('recordingReady', rows) }
            : { title: `${rows.length} recordings ready`, body: cap(`${several(rows.map(r => quoted(r, userId))) || 'they'} are ready to play.`), about: about('recordingReady', rows), category: 'RECORDINGS_READY' };
    }
};

/** Why, in fixed words: the stored reason can name a channel or another recording. */
function whyOf(error: string | null): string {
    const e = error ?? '';
    if (/^Server was not running/.test(e)) return ' PigTV was off when it was due.';
    if (/free space|disk space|appdata/i.test(e)) return ' The server was low on disk space.';
    if (/^Playback continued|live viewing/.test(e)) return ' The connection was in use for watching.';
    if (/Clashes with|^Other recordings used/.test(e)) return ' Another recording had the connection.';
    return '';
}
const problem: Kind<Item> = {
    id: 'recordingProblem', group: 'recordings', adminOnly: false, mergeMs: MERGE_MS, category: 'RECORDING_PROBLEM',
    still({ schedule }, userId, now, admin) {
        const rows = rowsOf(schedule);
        return Boolean(rows && (admin || isFor(rows.schedule, userId, admin)) && ['failed', 'missed', 'cut'].includes(outcomeOf(rows, now)));
    },
    words(items, userId, now) {
        const rows = found(items);
        if (rows.length > 1) return { title: `${rows.length} recordings had a problem`, body: cap(`${[several(rows.map(r => quoted(r, userId))), 'Open Recordings to see why.'].filter(Boolean).join('. ')}`), about: about('recordingProblem', rows) };
        const name = quoted(rows[0]!, userId), why = whyOf(rows[0]!.schedule.error);
        const [title, body] = {
            missed: ['Recording missed', `${name} was not recorded.${why}`],
            cut: ['Recording cut short', `${name} stopped early.${why} What was recorded is kept.`]
        }[outcomeOf(rows[0]!, now) as string] ?? ['Recording failed', `${name} did not record.${why}`];
        return { title: title!, body: cap(body!), about: about('recordingProblem', rows) };
    }
};

/** This look's clashes: working them out is the dear part, so once, not for each alert and device. */
let held: Clash[] | null = null;
const fresh = (): void => { held = null; };
interface Clash { loser: ScheduledRow; winner: ScheduledRow }
/** Still to be chosen between: the pair of a schedule that will wait, and the one it waits for. */
function clashes(now: number): Clash[] {
    const rows = recordingsDb.scheduled.listUpcoming().filter(s => !s.cancelling), byId = new Map(rows.map(r => [r.id, r]));
    return [...holds(rows, db.settings.getSync())].flatMap(([id, by]) => {
        const loser = byId.get(id), winner = by.map(w => byId.get(w)).find(Boolean);
        return loser && winner && recordingWindow(loser).startsAt > now ? [{ loser, winner }] : [];
    });
}
const clash: Kind<Item> = {
    id: 'recordingClash', group: 'recordings', adminOnly: false, mergeMs: MERGE_MS, category: 'RECORDING_CLASH',
    still: ({ schedule, other }, userId, now, admin) => (held ??= clashes(now)).some(c => [schedule, other].includes(c.loser.id) && [schedule, other].includes(c.winner.id) && !c.winner.chosen_at && recordingWindow(c.loser).startsAt > now
        && (isFor(c.loser, userId, admin) || isFor(c.winner, userId, admin))),
    words(items, userId) {
        const rows = found(items);
        if (rows.length > 1) return { title: `${rows.length} recording clashes`, body: 'There is no room for all of them. Open PigTV to choose which to keep.', about: about('recordingClash', rows) };
        const a = quoted(rowsOf(items[0]!.other!)!, userId), b = quoted(rows[0]!, userId);
        return { title: 'Two recordings clash', body: `There is no room for ${a === b ? 'two recordings at the same time' : `both ${a} and ${b}`}. Choose which to keep.`, about: about('recordingClash', rows) };
    }
};

/** Everything there is to tell now, told before or not (alerts.mts knows). */
function facts(now: number, { admins }: Listeners): Fact<Item>[] {
    recordingsDb.initSchema();
    const maker = (s: ScheduledRow): string[] => (s.created_by === null || s.created_by === undefined ? admins : [String(s.created_by)]);
    const out: Fact<Item>[] = [];
    const over = sqlite.getDb().prepare<[number], ScheduledRow>(`SELECT * FROM scheduled_recordings
        WHERE status IN ('completed', 'failed', 'missed') AND program_end >= ? ORDER BY program_start, id`).all(now - LOOK_BACK_MS);
    const seen = sqlite.getDb().prepare<[string], { at: number }>('SELECT at FROM alert_facts WHERE key = ?');
    for (const s of over) {
        const key = `recording:${s.id}`;
        if (seen.get(key)) continue; // its recordings need not be read again
        const rows: Rows = { schedule: s, parts: s.status === 'missed' ? [] : recordingsDb.recordings.listBySchedule(s.id) }, outcome = outcomeOf(rows, now);
        if (outcome === 'pending') continue;
        const at = Math.max(...rows.parts.map(r => r.ended_at ?? 0), s.status === 'missed' ? recordingWindow(s).floor : s.program_start);
        const tell = outcome !== 'silent' && now - at < NEWS_MS;
        out.push({ key, kind: outcome === 'ready' ? ready.id : problem.id, item: { schedule: s.id, ...(gameIdOf(rows) ? { game: gameIdOf(rows)! } : {}) }, at, expiresAt: now + NEWS_MS,
            users: !tell ? [] : outcome === 'ready' ? maker(s) : [...new Set([...maker(s), ...admins])] });
    }
    for (const { loser, winner } of (held = clashes(now))) {
        const starts = recordingWindow(loser).startsAt, last = loser.created_at >= winner.created_at ? loser : winner;
        // who just booked one by hand was told by the app; the other's owner was not
        const knows = last.rule_id === null && now - last.created_at < JUST_BOOKED_MS ? String(last.created_by) : null;
        out.push({ key: `clash:${Math.min(loser.id, winner.id)}:${Math.max(loser.id, winner.id)}`, kind: clash.id, item: { schedule: loser.id, other: winner.id }, at: last.created_at,
            expiresAt: starts, urgent: starts - now <= HOUR, users: winner.chosen_at ? [] : [...new Set([...maker(loser), ...maker(winner)])].filter(u => u !== knows) });
    }
    return out;
}

const id = 'recordings', kinds = [ready, problem, clash];
export { id, kinds, facts, fresh, outcomeOf, nameOf };
