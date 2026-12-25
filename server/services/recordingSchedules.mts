/**
 * A recording's schedule: made, listed, changed and moved, its status, and which one records when several clash.
 * Nothing here starts, watches or stops a capture: the recording engine does (recordingEngine.mts), from these rows.
 */
import * as db from '../db.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import { getDb } from '../db/sqlite.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import { bareChannelId } from './channelIds.mts';
import { recordingWindow, stopOf } from './recordingWindow.mts';
import { noteAiring, followedFrom, wasAt, normTitle, tvgIdFor } from './recordingGuideStart.mts';
import { isNoTitle } from './programmeFields.mts';
import { clashOutcome, shutOut, waitsNow } from './recordingClash.mts'; // #12, D-42: who records when schedules clash
import * as recordingRows from './recordingRows.mts'; // R6, #217: rows as the API lists them
import { programmeImage, channelLogo, withImage, withEndView, withTeams } from './recordingRows.mts';
import { channelIdentity, openRow, noChannel, forgetGone } from './recordingRoute.mts';
import { active } from './recordingCapture.mts';
import * as epgMapping from './epgMapping.mts';
import * as notify from './notify.mts';
import type { Settings } from '../db.mts';
import type { ScheduledRow, ScheduleStatus, StatusExtra } from '../db/recordingsDb.mts';
import type { CaptureEntry } from './recordingCapture.mts';
import type { EndView } from './recordingGuideEnd.mts';
import type { Coordinator } from './recordingRoute.mts';
import type { Listed } from './recordingRows.mts';
import type { WindowRow } from './recordingWindow.mts';

/** What a schedule is made from (POST /recordings/schedule, a rule's pass). */
export interface ProgramAsk {
    sourceId: number; channelItemId: string; channelName?: string | null | undefined; channelLogo?: string | null | undefined; title?: string | null | undefined; description?: string | null | undefined;
    programStart: number; programEnd: number; preBufferMin?: number | undefined; postBufferMin?: number | undefined; createdBy?: number | null | undefined;
    exclude?: Set<number> | null; gameId?: string | null | undefined; guard?: (() => boolean) | null; ruleId?: number | null; listedAs?: string | null; guideId?: string | null;
    /** A rule's own pending booking of this game, on the channel the guide showed before: this one takes its place. */
    replaces?: number | null;
    /** The official game this is for when it is not linked to one (`gameId`): a Test's day. */
    fixtureId?: string | null;
    /** A rule's, of a broadcast already on air (recordingsDb.joins). */
    joined?: { cut: boolean } | null;
    /** Whether a programme at a time is not of a game, by the start that has now (recordingRules): what records it is no booking of the game. */
    notOf?: ((gameId: string, start: number, end: number) => boolean) | null;
}
/** A schedule made or found for an ask: `reused` and `alreadyScheduled` were there already; `refused` alone is a rule's no longer eligible. */
export type MadeSchedule = (ScheduledRow & { reused?: true; alreadyScheduled?: true; refused?: never }) | { refused: true };
type Clashing = ScheduledRow & { conflictsWith?: number[] | undefined; beatenBy?: number[] | undefined };
interface Listing { itemId: string; guideId: string | null }
interface MoveTarget { sourceId?: unknown; channelItemId?: unknown; stableId?: unknown; programStart?: unknown; programEnd?: unknown; channelName?: string | null; channelLogo?: string | null }
type Row = ReturnType<typeof listScheduled>[number] | Listed<ScheduledRow>;
/** An edit's answer: the row as listed, or why not. */
export type Edited = { row: Row; status?: never; error?: never } | { status: number; error: string; row?: never };

const coordinator = streamCoordinator as unknown as Coordinator;

/** The engine's own steps: for an edit, a running recording's stop is timed again; for a choice, what a due booking would cost is weighed as at its start. */
let armHardStop: (scheduleId: number, entry: CaptureEntry) => void, wouldSpare: (schedule: ScheduledRow, settings: Settings) => Promise<ScheduledRow | null>, tickSoon: () => void = () => {};
function wire(steps: { armHardStop: typeof armHardStop; wouldSpare: typeof wouldSpare; tickSoon: typeof tickSoon }): void { ({ armHardStop, wouldSpare, tickSoon } = steps); }

/**
 * Where a channel is listed now: { itemId, guideId } or null. One stream (`stableId`) can be listed under several guide ids:
 * the listing is the one with the guide id the client saw (`guideId`), else the one at the position it named. Otherwise the
 * first, with no guide id: nothing says which listing was meant.
 */
function listingOf(sourceId: number, itemId: string, stableId: string | null = null, guideId: string | null = null): Listing | null {
    const { rowTvgId } = epgMapping;
    const rows = getDb().prepare<[number, string], { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }>(`SELECT item_id, stable_id, tvg_id, data FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND ${stableId ? 'stable_id' : 'item_id'} = ?
        ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC`).all(sourceId, stableId || String(itemId))
        .map((r) => ({ itemId: String(r.item_id), guideId: rowTvgId(sourceId, r) }));
    const at = rows.find(r => r.itemId === String(itemId));
    if (guideId) {
        const named = at && at.guideId === guideId ? at : rows.find(r => r.guideId === guideId);
        if (named) return named;
        return rows.length ? { itemId: (at || rows[0])!.itemId, guideId } : null;
    }
    return at || (rows.length ? { itemId: rows[0]!.itemId, guideId: null } : null);
}

/** D-97: asked for at a time the guide has moved a booking from, where it has another episode now. */
const OTHER_EPISODE = 'The guide has moved the episode you set to record at that time, and it still records at its new time. Another episode is on at that time now. To record both, cancel the one you have, set this one, then set the other again.';
/** The slot a rule asks for is booked for another game (scheduleFromProgram). */
class SlotTaken extends Error {}

async function scheduleFromProgram({
    sourceId, channelItemId, channelName, channelLogo: channelLogoUrl,
    title, description, programStart, programEnd,
    preBufferMin, postBufferMin, createdBy, exclude = null, gameId = null, guard = null, ruleId = null, listedAs = null, guideId = null, replaces = null, fixtureId = null, notOf = null, joined = null
}: ProgramAsk): Promise<MadeSchedule> {
    if (!sourceId || !channelItemId) throw new Error('sourceId and channelItemId are required');
    // Store the bare item_id, not the client's composite m3u_<source>_<item>
    channelItemId = bareChannelId(channelItemId);
    if (!programStart || !programEnd || programEnd <= programStart) {
        throw new Error('Valid programStart/programEnd are required');
    }

    const settings = await db.settings.get();
    const pre = Number.isFinite(preBufferMin) ? preBufferMin : settings.defaultPreBufferMin;
    // #358 (Mark, 20 Nov; C-M): a game ESPN follows stops at ESPN's end, so its usual Finish late is 0, not Settings'
    const post = Number.isFinite(postBufferMin) ? postBufferMin : validGameId(gameId) ? 0 : settings.defaultPostBufferMin;

    // #329: the check and the insert are one synchronous transaction (no await in it), so two requests for one game
    // never both insert, whichever path (the route, a rule) makes them.
    let replaced: ScheduledRow | null = null, lengthened: number | null = null;
    const write = getDb().transaction((): MadeSchedule => {
        // 1.16.0 (Codex 1100 fix check, high): `guard` (recordingRules: is the rule still eligible?) is asked inside the
        // transaction, after the settings await: false finds and writes nothing
        // Nor is anything booked for a rule on a provider that was deleted since it read the channels.
        if (guard && (!getDb().prepare('SELECT 1 FROM app_sources WHERE id = ?').get(Number(sourceId)) || !guard())) return { refused: true } as const;
        // Codex on 4.4.0 (high): the old channel's booking goes only with the new one made: a refusal, a failure or a
        // restart in between leaves it. One that has started, is no longer the rule's, or a viewer has just chosen or changed stays as it is.
        if (replaces && (scheduledDb.isKept(replaces) || !(replaced = unbook(replaces, ruleId)))) return { refused: true } as const;
        // #329: one game, one active schedule (household-wide, as schedules are): a schedule for a fixture game that one
        // already records (or will) answers with that one, marked `alreadyScheduled`, and creates nothing. #347: per
        // airing: an active schedule of the game whose airing overlaps this one (a Test's next day is its own).
        const sameGame = validGameId(gameId) ? scheduledDb.findActiveByGame(gameId, programStart, programEnd, null, notOf) : null;
        if (sameGame) return { ...sameGame, alreadyScheduled: true } as const;

        // `listedAs`: the channel's stable id as the client listed it: a sync since may have put it at another position
        // and another channel at its old one, so the identity decides (as moveScheduled); gone, nothing is made.
        const listed = listingOf(sourceId, channelItemId, listedAs, guideId);
        if (listedAs) {
            if (!listed) throw Object.assign(new Error(`${channelName || 'That channel'} is no longer in the channel list, so it can't be recorded.`), { status: 409, code: 'channel_gone' });
            channelItemId = listed.itemId;
        }

        // One schedule per programme - unless the caller says that one is not this programme's
        // (`exclude`: recordingRules, another episode's schedule in the same slot; 0269).
        // By the channel's identity: its list position may hold another channel's booking since a reorder (#377).
        const stableId = channelIdentity(sourceId, channelItemId);
        const existing = scheduledDb.findByProgram(sourceId, String(channelItemId), programStart, stableId);
        // D-97: asked for where the guide has moved it from (sent twice, or from a guide read before): that booking, never a second one
        const followed = ruleId === null && !(existing && normTitle(existing.title) === normTitle(title))
            ? followedFrom(getDb(), { sourceId: Number(sourceId), channelItemId: String(channelItemId), stableId, title, description, start: programStart }) : null;
        const itsGame = followed && scheduledDb.gameOf(followed.row);
        if (followed && !(validGameId(gameId) && itsGame && itsGame !== gameId)) {
            if (followed.unclear) throw refusal('programme_moved', followed.row, OTHER_EPISODE);
            return reused(linkGame(followed.row, gameId));
        }
        // Codex on 4.4.0 (round 2, high): the slot is another game's: a rule neither counts it as this game's booking nor gives
        // up the one it has. Thrown, so nothing of this transaction stays
        // (round 3: also one booked for a Test's day, whose game is in schedule_fixture alone, and one asked for by such a day: `fixtureId`)
        const wanted = validGameId(gameId) ? gameId : fixtureId, its = existing && ruleId !== null && wanted ? scheduledDb.gameOf(existing) : null;
        if (its && its !== wanted) throw new SlotTaken();
        // Codex on 1113 (high): marked `reused` (not enumerable: never in an answer), so a rule never takes it for its own
        // Codex on 4.4.0 (round 3): a viewer's own that a rule finds is not linked to the game: the link decides when it ends, and that is its maker's to say
        // A viewer asks for a join: theirs too now, and to the end of what they asked for; never one told to stop, which would end all the same
        if (existing && ruleId === null && isEnding(existing.id)) throw refusal('cancelling', existing, 'That recording is still being stopped. Try again in a moment.');
        if (existing && ruleId === null) {
            if (scheduledDb.unjoin(existing.id, post ?? 0) && programEnd > existing.program_end) getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(programEnd, existing.id);
            const { program_end, post_buffer_min } = scheduledDb.getById(existing.id)!;
            if (program_end !== existing.program_end || post_buffer_min !== existing.post_buffer_min) lengthened = existing.id;
            Object.assign(existing, { program_end, post_buffer_min });
        }
        if (existing && !(exclude && exclude.has(existing.id))) return reused(ruleId !== null && existing.rule_id === null ? existing : linkGame(existing, gameId));
        // #347 (Codex, Apple batch sign-off; D-72): this airing's recording is still being cancelled: nothing new until it
        // has stopped (a replacement made now would race the stop)
        const going = scheduledDb.findCancellingFor({ gameId: validGameId(gameId) ? gameId : null, start: programStart, end: programEnd,
            sourceId, channelItemId: String(channelItemId), stableId });
        if (going) throw refusal('cancelling', going, 'That recording is still being cancelled. Try again in a moment.');
        if (joined && inJoinsWay(programEnd + post! * 60000)) return { refused: true } as const;

        const created = scheduledDb.create({
            title: title || 'Untitled Program',
            description: description || null,
            source_id: sourceId,
            channel_item_id: String(channelItemId),
            // What the schedule is FOR. Resolved now, while the playlist still says
            // where this channel is; by the time it records, the position may not.
            channel_stable_id: stableId,
            guide_id: listed ? listed.guideId : null,
            channel_name: channelName || null,
            channel_logo: channelLogo(channelLogoUrl),
            program_start: programStart,
            program_end: programEnd,
            pre_buffer_min: pre!,
            post_buffer_min: post!,
            created_by: createdBy || null,
            created_at: Date.now(),
            // #409 (Codex fix check on 1118, high): a rule's pass: its rule_id and its schedule_rule_made entry with the insert itself, never
            // stamped afterwards (a later stamp could take a row it only found)
            rule_id: Number.isInteger(ruleId) ? ruleId : null
        }, joined);
        if (ruleId === null && isNoTitle(title) && !isListedAs(created, title!)) scheduledDb.setUntitled(created.id); // #644
        // R6: the programme's artwork, when the guide has it.
        const image = programmeImage(sourceId, channelItemId, programStart);
        if (image) {
            getDb().prepare('UPDATE scheduled_recordings SET image_url = ? WHERE id = ?').run(image, created.id);
            return linkGame(scheduledDb.getById(created.id)!, gameId);
        }
        return linkGame(created, gameId);
    });
    let answer: MadeSchedule;
    try { answer = write(); } catch (err) {
        if (err instanceof SlotTaken) return { refused: true };
        throw err;
    }
    if (!answer.refused && !answer.alreadyScheduled && answer.rule_id === null) noteAiring(getDb(), answer);
    if (!answer.refused && endsSoon(answer)) tickSoon(); // #598: over before the next look at what is due, it would be marked missed
    if (replaced) saidUnbooked(replaced, ruleId, 'game moved to another channel');
    if (lengthened !== null) {
        choiceEpoch++; // new times can change who wins a clash
        const entry = active.get(lengthened);
        if (entry && !entry.stopRequested) armHardStop(lengthened, entry);
    }
    return answer;
}

/** Whether the guide has a programme really called this at the booking's time. */
function isListedAs(s: ScheduledRow, title: string): boolean {
    const guide = tvgIdFor(getDb(), s);
    return Boolean(guide && getDb().prepare('SELECT 1 FROM epg_live WHERE channel_id = ? AND start_time = ? AND lower(trim(title)) = ?').get(guide, s.program_start, title.trim().toLowerCase()));
}

/** Two of the engine's ticks: what ends sooner may be over before one starts it. */
const TICKS_MS = 30 * 1000;
/** A booking on now, waiting to be started, that ends within them. */
function endsSoon(s: ScheduledRow): boolean {
    const { startsAt, stopsAt } = recordingWindow(s), now = Date.now();
    return s.status === 'scheduled' && startsAt <= now && stopsAt > now && stopsAt - now < TICKS_MS;
}

/** A join that has been told to stop (recordingMakeWay.mts). */
const isEnding = (id: number): boolean => active.get(id)?.stopRequested === true && scheduledDb.isJoin(id);
/** What a join until `until` would not have the time to itself for: a recording on or beginning by then, or another join (not with `others`). */
function inJoinsWay(until: number, self: number | null = null, others = false): ScheduledRow | undefined {
    const joins = scheduledDb.joins();
    return scheduledDb.listUpcoming().find(r => r.id !== self && !r.cancelling && (joins.has(r.id) ? !others : r.status === 'recording' || recordingWindow(r).startsAt <= until));
}

/** Cancels a rule's booking that has not started, and clears every rule's hit on it (no viewer cancelled it); its caller says so once that is written (saidUnbooked). -> the booking as it was, or null (started, or not the rule's). */
const unbook = (id: number, ruleId: number | null): ScheduledRow | null => getDb().transaction(() => {
    const live = stillPending(id);
    if (!live || live.rule_id !== ruleId) return null;
    getDb().prepare("UPDATE scheduled_recordings SET status = 'cancelled', rule_id = NULL WHERE id = ?").run(id);
    getDb().prepare('DELETE FROM recording_rule_hits WHERE schedule_id = ?').run(id);
    return live;
})();
function saidUnbooked(row: ScheduledRow, ruleId: number | null, why: string): void {
    coordinator.clearPrompt(row.id);
    console.log(`[Recordings] Schedule #${row.id} "${row.title}" (${row.channel_name || '?'}): ${row.status} -> cancelled: rule #${ruleId}'s ${why}`);
}

/** Codex on 1113: a schedule that was already there (found, not made). */
function reused(schedule: ScheduledRow): MadeSchedule {
    if (schedule) Object.defineProperty(schedule, 'reused', { value: true, enumerable: false });
    return schedule;
}

/** #347: POST /recordings/schedule's 409 `cancelling` (C-M): the schedule it is about, with words for people. */
function refusal(code: string, schedule: ScheduledRow, message: string) {
    return Object.assign(new Error(message), { status: 409, code, scheduleId: schedule.id });
}

/** #217: a schedule made for a fixture game (`gameId`) records until that game ends (recordingGuideEnd.eventStop). */
const GAME_ID_RE = /^[\x21-\x7e]{1,200}$/; // a collector id ("espn:soccer/eng.1:123", "aflw:…"): printable, no spaces
const validGameId = (gameId: unknown): gameId is string => typeof gameId === 'string' && GAME_ID_RE.test(gameId);
function linkGame(schedule: ScheduledRow, gameId: unknown): ScheduledRow {
    if (!schedule || schedule.sport_game_id || !validGameId(gameId)) return schedule;
    getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ? AND sport_game_id IS NULL').run(gameId, schedule.id);
    recordingRows.saveGameTeams(gameId); // Codex fix check on 1.4.3 (high): its sides, kept past the catalogue
    return scheduledDb.getById(schedule.id)!;
}

const RECENT_PROBLEMS_MS = 7 * 24 * 60 * 60 * 1000; // how long a missed/failed schedule stays visible (0156)

/**
 * #12 (D-42): choose a schedule over the ones it clashes with ("Record this one instead"). Only one that has not
 * started; a running recording is never stopped by a choice. -> the schedule as listed, or null (unknown or started).
 */
function chooseScheduled(id: number, { expectBeatenBy = null }: { expectBeatenBy?: unknown } = {}): ({ changed: true; beatenBy: number[] } | (Row & { changed?: never })) | null {
    const row = scheduledDb.getById(id);
    if (!row || !['scheduled', 'waiting'].includes(row.status)) return null;
    // 1.18.0 (Codex fix check, medium): the winners the viewer was asked about. Checked here, with no await before the
    // choice is stored, so another device's change in between is never displaced unseen: { changed, beatenBy } instead.
    if (Array.isArray(expectBeatenBy)) {
        const now = (listScheduled().find(r => r.id === id)?.beatenBy || []).slice().sort((a, b) => a - b);
        const asked = [...new Set(expectBeatenBy)].sort((a, b) => a - b);
        if (now.length !== asked.length || now.some((v, i) => v !== asked[i])) return { changed: true, beatenBy: now };
    }
    scheduledDb.choose(id);
    choiceEpoch++; // 0411: a start already under way re-checks that it still wins (startStillWanted)
    if (row.status === 'waiting' && String(row.error || '').startsWith(CLASH_PREFIX)) setScheduleStatus(id, 'scheduled', { error: null });
    console.log(`[Recordings] Schedule #${id} "${row.title}": chosen over its clashes`);
    return listScheduled().find(r => r.id === id) || null;
}

/** Due bookings that wait only so as not to cost one made first its provider (the engine's last look at each): the booking they wait for. */
const sparing: Map<number, number> = new Map();
/** Those of them that still do, by what their rows say now. */
function sparedNow(rows: ScheduledRow[]): Map<number, number[]> {
    const out: Map<number, number[]> = new Map();
    for (const [id, winnerId] of sparing) {
        const row = rows.find(r => r.id === id), winner = rows.find(r => r.id === winnerId);
        if (row?.status === 'waiting' && winner && !row.clash_winner && row.error === clashReason(winner)) out.set(id, [winnerId]);
        else if (!row || row.status !== 'waiting' || !winner) sparing.delete(id);
    }
    return out;
}
function waitsToSpare(id: number, winner: ScheduledRow): void { sparing.set(id, winner.id); }
/** chooseScheduled over the winners the viewer was asked about: for one that waits to spare another, what it would cost is worked out again first, as its providers and the recordings running may have changed since the last look. */
async function chooseChecked(id: number, expectBeatenBy: number[]): Promise<ReturnType<typeof chooseScheduled>> {
    const row = sparing.has(id) ? stillPending(id) : null;
    if (row) {
        try {
            const winner = await wouldSpare(row, await db.settings.get()), now = stillPending(id);
            if (sparing.has(id) && now && now.program_start === row.program_start && now.channel_stable_id === row.channel_stable_id) {
                if (!winner) sparing.delete(id);
                else if (winner.id !== sparing.get(id)) {
                    setScheduleStatus(id, 'waiting', { error: clashReason(winner) }, { pendingOnly: true });
                    waitsToSpare(id, winner);
                }
            }
        } catch (e) { return { changed: true, beatenBy: listScheduled().find(r => r.id === id)?.beatenBy || [] }; } // its channel cannot be found just now, so neither can what it would cost
    }
    return chooseScheduled(id, { expectBeatenBy });
}

/**
 * The upcoming/in-progress list, same as ever, plus - only when asked - schedules
 * that ended up missed or failed whose programme ended within the last 7 days
 * (0156). Without `includeRecent` the result is exactly listUpcoming(): the plain
 * route stays byte-for-byte compatible with what the Apple client already decodes.
 */
function listScheduled({ includeRecent = false, settings = null }: { includeRecent?: boolean; settings?: Settings | null } = {}) {
    // R6 (additive): `image` in place of image_url, the only change to these rows.
    // #12 (C-M, additive): `conflictsWith` lists the schedules this one clashes with, when there are any.
    // #12 (D-42, additive): `beatenBy` lists those that win its clashes: this one waits for them (clashReason), or
    // for the connection a running one holds (D-93, shutOut), or one that needs the only provider free for it (sparing).
    const rows = scheduledDb.listUpcoming();
    const known = settings || db.settings.getSync();
    const found = clashOutcome(rows, known).conflicts, spared = sparedNow(rows);
    for (const [id, [winner]] of spared) if (!found.get(winner!)?.includes(id)) found.set(winner!, [...(found.get(winner!) ?? []), id]); // said on both
    const beatenBy = new Map([...spared, ...shutOut(rows.filter(r => !noChannel(r)), known), ...holds(rows, known)]);
    const upcoming = rows.map((r): Clashing => found.has(r.id) || beatenBy.has(r.id)
        ? { ...r, conflictsWith: found.get(r.id) || beatenBy.get(r.id), ...(beatenBy.has(r.id) ? { beatenBy: beatenBy.get(r.id) } : {}) } : r)
        .map(withEndView(rows)).map(withImage) as Listed<Clashing & EndView>[];
    // 1.3.1 (C-M): a game schedule names its two sides ()
    if (!includeRecent) return withTeams(upcoming);
    const problems = scheduledDb.findRecentProblems(Date.now() - RECENT_PROBLEMS_MS);
    const recent: typeof upcoming = problems.map(withEndView(problems)).map(withImage);
    return withTeams([...upcoming, ...recent]);
}

/**
 * #49 (0444): "Change recording": a schedule's start-early / finish-late minutes. `pre`/`post` are whole minutes or
 * null (unchanged); the caller has validated them. Start and stop are never stored: every reader works them out from
 * program_start/program_end and these two columns (findDueToStart, stopTimeOf with its event stop and 4 h cap), so
 * changing the columns is the whole edit. Not started (`scheduled`, `waiting`): both may change. Recording: only `post`,
 * and the hard stop is re-armed from the database (armHardStop), as when the guide moves an end. A change that puts the
 * stop at or before now is refused (stopping now is the Stop action's job). A rule's schedule keeps its `rule_id`.
 * Returns { row } (as listed) or { status, error }.
 */
function editScheduled(id: number, { pre = null, post = null }: { pre?: number | null; post?: number | null } = {}, { now = Date.now() }: { now?: number } = {}): Edited {
    const schedule = scheduledDb.getById(id);
    if (!schedule || !['scheduled', 'waiting', 'recording'].includes(schedule.status) || schedule.cancelling) {
        return { status: 404, error: 'No upcoming or running schedule with that id' };
    }
    if (schedule.status === 'recording' && pre !== null) {
        return { status: 409, error: 'This recording has started, so it cannot start earlier or later.' };
    }
    const next = { ...schedule, ...(pre !== null ? { pre_buffer_min: pre } : {}), ...(post !== null ? { post_buffer_min: post } : {}) };
    if (post !== null && stopTimeOf(next) <= now) {
        return { status: 409, error: 'That would end the recording now. Use Stop instead.' };
    }
    getDb().prepare('UPDATE scheduled_recordings SET pre_buffer_min = ?, post_buffer_min = ? WHERE id = ?')
        .run(next.pre_buffer_min, next.post_buffer_min, id);
    getDb().prepare('UPDATE schedule_rule_made SET changed = 1 WHERE schedule_id = ?').run(id);
    choiceEpoch++; // 0445 (Codex 0444 round 1, high): new times can change who wins a clash; a start under way re-checks
    console.log(`[Recordings] Schedule #${id} "${schedule.title}": start early ${next.pre_buffer_min} min, finish late ${next.post_buffer_min} min`);
    const entry = active.get(id);
    if (schedule.status === 'recording' && entry && !entry.stopRequested) armHardStop(id, entry);
    const row = listScheduled().find(r => r.id === id) || withImage(scheduledDb.getById(id)!);
    return { row };
}

/**
 * #329 (Codex round 1): "Record on B instead", atomically. In one synchronous transaction the schedule, still
 * `scheduled` or `waiting`, is pointed at the target channel and programme (as POST /recordings/schedule takes them):
 * the same row, so its game link (one game, one schedule), padding and id stay. It becomes the viewer's own pick
 * (`rule_id` cleared, so its rule leaves it alone) and waits afresh (status `scheduled`, no reason, no clash choice).
 * -> { row } as GET /scheduled lists it, or { status, error }: 400 a target scheduling would refuse, 404 unknown, 409
 * recording (never stopped by a move) or finished, or another schedule already has the target programme.
 */
function moveScheduled(id: number, target: MoveTarget = {}): Edited {
    const sourceId = Number(target.sourceId);
    const programStart = Number(target.programStart), programEnd = Number(target.programEnd);
    if (!Number.isInteger(sourceId) || sourceId <= 0 || !target.channelItemId || typeof target.channelItemId !== 'string'
        || !Number.isFinite(programStart) || !Number.isFinite(programEnd) || programStart <= 0 || programEnd <= programStart) {
        return { status: 400, error: 'sourceId, channelItemId, programStart and programEnd are required' };
    }
    // 1080 (#329, Codex round 2 on 1.6.2, high): optional `stableId`, the channel's identity as the client listed it
    const stableId = typeof target.stableId === 'string' && target.stableId.trim() ? target.stableId.trim() : null;
    if (target.stableId !== undefined && target.stableId !== null && !stableId) return { status: 400, error: 'stableId must be a channel id' };
    const result = getDb().transaction(() => {
        const row = scheduledDb.getById(id);
        if (!row) return { status: 404, error: 'No upcoming schedule with that id' };
        const where = row.channel_name || 'its channel';
        if (row.status === 'recording') return { status: 409, error: `It is already recording on ${where}; stop it first to record on another channel.` };
        if (!['scheduled', 'waiting'].includes(row.status) || row.cancelling) return { status: 409, error: 'This recording has finished or no longer exists, so it cannot be moved.' };
        // 1080 (Apple Codex review, high): never onto an airing that has already ended (it would be missed at once)
        if (programEnd <= Date.now()) return { status: 409, error: `That airing has already ended. It still records on ${where}.` };
        // 1080: a lineup sync since the client loaded may have listed that channel at another position (and given its old one
        // to another channel): the identity decides where it is now; gone from the lineup, nothing changes.
        let channelItemId = String(bareChannelId(target.channelItemId));
        const listed = listingOf(sourceId, channelItemId, stableId);
        if (stableId) {
            if (!listed) return { status: 409, error: `${target.channelName || 'That channel'} is no longer in the channel list, so it cannot be moved there. It still records on ${where}.` };
            channelItemId = listed.itemId;
        }
        // 1083 (Apple Codex round 2, medium): already there (a retry whose answer was lost, or a stale page): nothing is
        // written, so the rule link, the clash choice and the waiting state stay.
        // Codex fix check of 1083: the same feed by its identity (a position can be recycled to another feed, or the feed
        // listed elsewhere), the position only for a row without one; the same airing by its start (the guide may have
        // moved its end since: that is kept).
        const identity: string | null = stableId || channelIdentity(sourceId, channelItemId);
        const sameFeed = Number(row.source_id) === sourceId
            && (row.channel_stable_id ? row.channel_stable_id === identity : String(row.channel_item_id) === channelItemId);
        // D-97: or it was, and the guide has moved it on since
        const was = sameFeed ? wasAt(getDb(), row, programStart)?.now : null;
        if (sameFeed && (Number(row.program_start) === programStart || was === 'gone')) return { same: row };
        if (was === 'other') return { status: 409, error: OTHER_EPISODE };
        const there = scheduledDb.findByProgram(sourceId, channelItemId, programStart, identity);
        if (there && there.id !== id) return { status: 409, error: `Something else is already set to record on ${there.channel_name || 'that channel'} at that time.` };
        // #347 (Codex sign-off): one game, one active schedule per airing, as POST /recordings/schedule: never moved onto an
        // airing another active schedule of the same game overlaps
        const same = validGameId(row.sport_game_id) ? scheduledDb.findActiveByGame(row.sport_game_id, programStart, programEnd, id) : null;
        if (same) return { status: 409, error: `This game is already set to record on ${same.channel_name || 'another channel'} at that time.` };
        // #409: rule_id cleared, so no longer the rule's own making either (the schedule_rule_made triggers): an unfollow leaves it
        // the new programme's own guide slot: an end the guide moved for the old one (program_end_original) goes with it
        getDb().prepare(`UPDATE scheduled_recordings SET source_id = ?, channel_item_id = ?, channel_stable_id = ?, guide_id = ?, channel_name = ?,
            channel_logo = ?, program_start = ?, program_end = ?, program_end_original = NULL, image_url = ?, rule_id = NULL, status = 'scheduled', error = NULL,
            chosen_at = NULL, clash_winner = NULL WHERE id = ?`)
            .run(sourceId, channelItemId, stableId || channelIdentity(sourceId, channelItemId), listed ? listed.guideId : null, target.channelName || null,
                channelLogo(target.channelLogo), programStart, programEnd, programmeImage(sourceId, channelItemId, programStart), id);
        scheduledDb.unjoin(id);
        scheduledDb.clearEndGame(id); // #625: of the listing it was on (POST …/move looks at the new one)
        // #582: nor does any other wait for where this one was: it lost to a booking that has gone from there
        getDb().prepare('UPDATE scheduled_recordings SET clash_winner = NULL WHERE clash_winner = ?').run(id);
        return { from: row, to: scheduledDb.getById(id) };
    })();
    if (result.error) return result;
    if (result.same) return { row: listScheduled().find(r => r.id === id) || withImage(result.same) };
    noteAiring(getDb(), result.to!, true);
    forgetGone(id);
    coordinator.clearPrompt(id); // a viewer asked for the old channel's connection is asked no more
    choiceEpoch++; // a start under way re-checks (startStillWanted: the row no longer names its channel)
    console.log(`[Recordings] Schedule #${id} "${result.to!.title}" moved from ${result.from!.channel_name || '?'} to ${result.to!.channel_name || '?'}`);
    return { row: listScheduled().find(r => r.id === id) || withImage(result.to!) };
}

/**
 * scheduledDb.setStatus, plus one log line per actual status change (0156).
 *
 * `schedule` is either the row already in hand (its `.status` is trusted as
 * "before", no extra query) or a bare id (the current row is read first to
 * find it). Every path that changes a schedule's status goes through this -
 * including the `missed` paths in tick() and reconcileOnStartup(), which used
 * to set the status with no log line at all - so nothing is silent. A status
 * that does not actually change is never logged (the tick's own guard around
 * `waiting` already avoided repeating that one; this covers every other
 * caller the same way, since "before" and "after" are simply compared).
 */
function setScheduleStatus(schedule: ScheduledRow | number, status: ScheduleStatus, extra: StatusExtra = {}, { pendingOnly = false }: { pendingOnly?: boolean } = {}): ScheduledRow | null | undefined {
    const id = (typeof schedule === 'object' && schedule !== null) ? schedule.id : schedule;
    const before = (typeof schedule === 'object' && schedule !== null) ? schedule : scheduledDb.getById(id);
    const prevStatus = before?.status;
    // #305: a schedule that waited keeps no reason once it records (unless the caller gives one).
    if (status === 'recording') extra = { error: null, clash_winner: null, ...extra };
    // #347 (Codex): the scheduler's own writes only while it is still pending and not being cancelled
    const updated = pendingOnly ? scheduledDb.setStatusIfPending(id, status, extra) : scheduledDb.setStatus(id, status, extra);
    if (updated && prevStatus && prevStatus !== status) {
        const title = updated.title || before?.title || 'Untitled';
        const channel = updated.channel_name || before?.channel_name || 'Unknown channel';
        const reason = extra.error ? `: ${extra.error}` : '';
        console.log(`[Recordings] Schedule #${id} "${title}" (${channel}): ${prevStatus} -> ${status}${reason}`);
        if (status === 'failed') {
            try { notify.recordingFailed(updated || before, extra.error); } catch (e) { /* best-effort (R11) */ }
        }
    }
    return updated;
}

/**
 * Where a recording's window ends: program end + post-buffer, or (#217) later while its sport event runs past that
 * (`event_stop`, never earlier: recordingGuideEnd.eventStop).
 */
function stopTimeOf(schedule: WindowRow): number {
    return stopOf(schedule); // 0442: capped at the current floor + 4 h
}

/** #347 (Codex): the schedule as it is now, while it is still the tick's to start (pending, not being cancelled), else null. */
function stillPending(id: number): ScheduledRow | null {
    const now = scheduledDb.getById(id);
    return now && ['scheduled', 'waiting'].includes(now.status) && !now.cancelling ? now : null;
}

/** #12 (D-42): why a schedule that loses its clash waits, naming the one that wins it. */
function clashReason(winner: ScheduledRow): string {
    const how = winner.status === 'recording' ? 'which is recording' : winner.status === 'completed' ? 'which recorded instead'
        : winner.chosen_at ? 'which was chosen instead' : 'which was scheduled first';
    return `Clashes with “${winner.title || 'another recording'}”, ${how}.`;
}
const CLASH_PREFIX = 'Clashes with ';
let choiceEpoch = 0;
/** The guide moved a booking (recordingGuideStart): nobody is asked for its old time, and a start under way looks again at who records. */
function movedInGuide(id: number): void { coordinator.clearPrompt(id); choiceEpoch++; }

/**
 * 0411 (0410 Codex round 1, high): the schedules each one waits for, by id: those that win its clash now (clashOutcome,
 * `hard`), else the winner it already lost to (`clash_winner`), for as long as that one holds: until it is cancelled,
 * deleted or never started (missed), or their windows no longer overlap. A winner that recorded or failed keeps the
 * hold, so a loser never records the part after the winner (D-42: it waits until someone chooses it), nor holds back another (#575). The overlap is
 * judged to `floor`, not an overrun (`stopsAt`): a schedule due during a winner's overtime is not held for it and starts late.
 */
function holds(rows: ScheduledRow[], settings: Partial<Settings>): Map<number, number[]> & { epoch?: number } {
    const { beatenBy, held } = waitsNow(rows, (from) => clashOutcome(from.filter(r => !noChannel(r)), settings, { hard: true }).beatenBy, openRow);
    return new Map([...beatenBy, ...[...held].map(([id, winner]): [number, number[]] => [id, [winner]])]);
}
/** The schedule `id` waits for now, or null. */
function holderOf(id: number, settings: Partial<Settings>): ScheduledRow | null | undefined {
    const winner = (holds(scheduledDb.listUpcoming(), settings).get(id) || [])[0];
    return winner ? scheduledDb.getById(winner) : null;
}

export {
    unbook, saidUnbooked, inJoinsWay, listingOf,
    wire, scheduleFromProgram, linkGame, chooseScheduled, chooseChecked, listScheduled, editScheduled, moveScheduled, setScheduleStatus, stillPending, stopTimeOf,
    clashReason, CLASH_PREFIX, choiceEpoch, movedInGuide, waitsToSpare, holds, holderOf
};
