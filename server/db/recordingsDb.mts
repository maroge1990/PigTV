/**
 * DVR / Recordings database layer
 *
 * Uses the same SQLite connection as content.db (server/db/sqlite.mts) but owns
 * its own tables. Kept in a separate module so the recording feature stays
 * self-contained and easy to lift out or disable.
 */
import { addColumn, ifTables } from './addColumn.mts';
import { getDb } from './sqlite.mts';
import { recordingWindow } from '../services/recordingWindow.mts';
import type { Flag } from './types.mts';

export type ScheduleStatus = 'scheduled' | 'waiting' | 'recording' | 'completed' | 'failed' | 'cancelled' | 'missed';

/** A scheduled_recordings row (what each column means: initSchema). Times are ms epoch. */
export interface ScheduledRow {
    id: number; title: string; description: string | null; source_id: number; channel_item_id: string;
    channel_name: string | null; channel_logo: string | null; program_start: number; program_end: number;
    pre_buffer_min: number; post_buffer_min: number; status: ScheduleStatus; recording_id: number | null;
    created_by: number | null; created_at: number; error: string | null; channel_stable_id: string | null;
    program_end_original: number | null; cancelling: number | null; rule_id: number | null; image_url: string | null;
    guide_id: string | null; chosen_at: number | null; clash_winner: number | null; sport_game_id: string | null; event_stop: number | null;
}

/** A recordings row (what each column means: initSchema). */
export interface RecordingRow {
    id: number; scheduled_id: number | null; title: string; channel_name: string | null; channel_logo: string | null;
    source_id: number | null; channel_item_id: string | null; file_path: string; started_at: number | null; ended_at: number | null;
    status: string; file_size_bytes: number | null; duration_sec: number | null; error: string | null;
    compress_status: string | null; original_size_bytes: number | null; compress_error: string | null;
    is_partial: Flag | null; missed_start_ms: number | null; ad_detect_status: string | null; ad_detect_error: string | null;
    provider_id: number | null; part: number | null; sport_game_id: string | null;
    native_status: string | null; native_error: string | null; native_attempts: number | null; native_version: number | null;
    work_dir: string | null; segment_state: string | null; segment_name: string | null; segment_folder: string | null;
    segment_attempts: number | null; segment_keep: string | null; segment_original: string | null; segment_parts: string | null; image_url: string | null;
}

export type NewSchedule = Pick<ScheduledRow, 'title' | 'description' | 'source_id' | 'channel_item_id' | 'channel_name' | 'channel_logo'
    | 'program_start' | 'program_end' | 'pre_buffer_min' | 'post_buffer_min' | 'created_by' | 'created_at'>
    & Partial<Pick<ScheduledRow, 'channel_stable_id' | 'guide_id' | 'rule_id'>>;
export type NewRecording = Pick<RecordingRow, 'scheduled_id' | 'title' | 'channel_name' | 'channel_logo' | 'source_id' | 'channel_item_id'
    | 'file_path' | 'started_at'> & Partial<Pick<RecordingRow, 'provider_id' | 'part'>>;
export type StatusExtra = Partial<Pick<ScheduledRow, 'recording_id' | 'error' | 'clash_winner'>>;
/** Bytes `from` on of a recording's kept original: one part, playable as a file. */
export interface PartRange { from: number; bytes: number; startSec: number; seconds: number }
/** The columns setSegmentFields may write. */
export type SegmentFields = Partial<Pick<RecordingRow, 'image_url' | 'file_path' | 'work_dir' | 'segment_state' | 'segment_name' | 'segment_folder'
    | 'segment_attempts' | 'segment_keep' | 'segment_original' | 'segment_parts' | 'status' | 'ended_at' | 'file_size_bytes' | 'duration_sec' | 'error'>>;
export interface Marker { id: number; start_ms: number; end_ms: number; type: string; source: string }
/** A login's place in a recording, as the API gives it. */
export interface Position { position_sec: number; watched: boolean; updated_at: number }
export type WatchRow = Pick<RecordingRow, 'id' | 'scheduled_id' | 'status' | 'part' | 'title' | 'duration_sec' | 'started_at' | 'ended_at'
    | 'source_id' | 'channel_item_id'> & { gameId: string | null; channel_stable_id: string | null; program_start: number | null;
    program_end: number | null; program_end_original: number | null; position_sec: number; watched: boolean };
type Id = number | bigint;
type UserId = number | string;
type PositionRow = Pick<Position, 'position_sec' | 'updated_at'> & { watched: Flag };

let initialized: boolean = false;

function initSchema() {
    if (initialized) return;
    const db = getDb();

    db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_recordings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            description TEXT,
            source_id INTEGER NOT NULL,
            channel_item_id TEXT NOT NULL,
            channel_name TEXT,
            channel_logo TEXT,
            program_start INTEGER NOT NULL, -- ms epoch, from EPG
            program_end INTEGER NOT NULL,   -- ms epoch, from EPG
            pre_buffer_min INTEGER NOT NULL DEFAULT 0,
            post_buffer_min INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'scheduled', -- scheduled|recording|completed|failed|cancelled|missed
            recording_id INTEGER,
            created_by INTEGER,
            created_at INTEGER NOT NULL,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sched_status_start ON scheduled_recordings(status, program_start);

        CREATE TABLE IF NOT EXISTS recordings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            scheduled_id INTEGER,
            title TEXT NOT NULL,
            channel_name TEXT,
            channel_logo TEXT,
            source_id INTEGER,
            channel_item_id TEXT,
            file_path TEXT NOT NULL,
            started_at INTEGER,
            ended_at INTEGER,
            status TEXT NOT NULL DEFAULT 'recording', -- recording|completed|failed
            file_size_bytes INTEGER,
            duration_sec INTEGER,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_recordings_status ON recordings(status);
    `);

    // Commercial breaks found in a recording.
    //
    // Separate rows rather than a JSON blob on the recording: a client asks
    // "what should I skip", and breaks are edited and re-detected
    // independently of the recording itself.
    db.exec(`
        CREATE TABLE IF NOT EXISTS recording_markers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            recording_id INTEGER NOT NULL,
            start_ms INTEGER NOT NULL,
            end_ms INTEGER NOT NULL,
            type TEXT NOT NULL DEFAULT 'ad',
            source TEXT NOT NULL DEFAULT 'comskip',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_markers_recording ON recording_markers(recording_id, start_ms);
    `);

    // How often break detection was tried on a recording, and when a failed one is tried again. Not columns of the
    // recording: those are what the clients read.
    db.exec(`
        CREATE TABLE IF NOT EXISTS ad_detect_tries (
            recording_id INTEGER PRIMARY KEY,
            tries INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0
        );
    `);

    // 0207: where each login stopped watching a recording. One row per (recording, user):
    // the Apple TV and the phone of one login share it (a paired device's token names the
    // login's user id), two logins never see each other's. user_id is TEXT, as devices.user_id
    // is; always written through String(req.user.id).
    db.exec(`
        CREATE TABLE IF NOT EXISTS recording_positions (
            recording_id INTEGER NOT NULL,
            user_id TEXT NOT NULL,
            position_sec REAL NOT NULL,
            watched INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (recording_id, user_id)
        );
    `);

    // Migrations for databases created before these columns existed (compress_*: read for recordings compressed before that was removed).
    for (const col of [
        'compress_status TEXT',      // null|pending|running|done|failed|skipped
        'original_size_bytes INTEGER',
        'compress_error TEXT',
        'is_partial INTEGER DEFAULT 0',
        'missed_start_ms INTEGER',   // how much of the programme was already gone
        'ad_detect_status TEXT',     // null|pending|running|done|failed|unavailable
        'ad_detect_error TEXT',
        // 0177 (multi-provider P7): the provider (a source id) this recording's
        // connection was on, and which part of its schedule it is - 1 for the first
        // (or only) one, 2 and 3 for the continuations made when a provider died
        // mid-recording. NULL on recordings made before.
        'provider_id INTEGER',
        'part INTEGER',
        // #345: the sport game it records (a C-R card's id), kept here so it outlives its schedule being dismissed
        'sport_game_id TEXT',
        // 0192 (audit R06): preparing a finished recording for the Apple client
        // ahead of the first Play. null (never queued) | pending | preparing |
        // ready | failed; the error and the number of attempts made so far.
        'native_status TEXT',
        'native_error TEXT',
        'native_attempts INTEGER DEFAULT 0',
        // 0203: how it was prepared (2: audio re-encoded and decode-checked); NULL before.
        'native_version INTEGER',
        // R3 (Wave 4): a segmented recording - HLS segments in appdata, one MP4 on the share at
        // the end (services/recordingSegments.mts). work_dir is its folder in appdata;
        // segment_state capturing | finishing | moving | done | failed; segment_name and
        // segment_folder are the file and channel-folder names the MP4 gets on the share.
        // All NULL for a recording made the usual way.
        'work_dir TEXT',
        'segment_state TEXT',
        'segment_name TEXT',
        'segment_folder TEXT',
        'segment_attempts INTEGER DEFAULT 0',
        // DVR-1 (0227): why the segments must outlive the MP4 (its check could not compare it with
        // them); NULL when the MP4 was fully checked. While set, the work folder is only deleted once
        // the segments are on the share as "<name>.ts" beside the MP4.
        'segment_keep TEXT',
        // F1 (0242): where that kept original was published (its own file, never one found there).
        'segment_original TEXT',
        // #554: where each part in a format of its own lies in the kept original (JSON, PartRange), when the parts have to be
        // downloaded one by one; '[]' for a .ts whose parts are alike; NULL: not looked at, or the MP4 holds all of it.
        'segment_parts TEXT',
        // R6: the programme's image from the guide (a URL; listed only as /api/logo/<key>).
        'image_url TEXT',
    ]) {
        addColumn(db, `ALTER TABLE recordings ADD COLUMN ${col}`);
    }

    // Which channel this schedule is FOR. channel_item_id is a playlist position,
    // and the provider moves them - a schedule made before a reorder would resolve
    // to whatever now sits at that line and record the wrong programme. Backfilled
    // and preferred at resolve time; see services/stableIds.js.
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN channel_stable_id TEXT');

    // R4 (0214): the end a schedule was made with, set the first time the guide moves its
    // program_end (services/recordingGuideEnd.mts); NULL means it never moved.
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN program_end_original INTEGER');

    // #347: a schedule whose cancel (DELETE /recordings/scheduled/:id) is under way (stopping its recording can take a
    // while): set before anything is awaited, so no new schedule request is answered with it, nothing starts it, and it is
    // listed as `cancelling`. A restart finds a cancel it interrupted still set: recordingEngine.reconcileOnStartup finishes
    // it (the person asked for it), then clears every mark.
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN cancelling INTEGER');

    // R5: recording rules. A rule makes schedules (scheduled_recordings.rule_id says which); each
    // airing or event it has acted on is a hit, kept even when its schedule is cancelled, so a
    // cancelled one is never made again. services/recordingRules.mts.
    db.exec(`
        CREATE TABLE IF NOT EXISTS recording_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,            -- 'sport' (a team, league or word, as the follow list) | 'series' (a title on one channel) | 'team' (#198)
            match TEXT NOT NULL,
            source_id INTEGER,             -- series: the channel
            channel_item_id TEXT,
            channel_stable_id TEXT,
            channel_name TEXT,
            pre_buffer_min INTEGER,        -- NULL: the Settings default
            post_buffer_min INTEGER,
            new_only INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_by INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS recording_folders (
            identity TEXT PRIMARY KEY       -- #580: written into the work folder too; kept after the recording is deleted
        );

        -- 0270: files a deleted recording's writer made and may still hold (recordingOwners):
        -- removed when that writer ends, or at the next start.
        CREATE TABLE IF NOT EXISTS recording_cleanup (
            path TEXT PRIMARY KEY,
            recording_id INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS recording_rule_hits (
            rule_id INTEGER NOT NULL,
            identity TEXT NOT NULL,
            schedule_id INTEGER,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (rule_id, identity)
        );
        CREATE INDEX IF NOT EXISTS idx_rule_hits_schedule ON recording_rule_hits(schedule_id);
    `);
    // #580: whose folder it is, once the mark is safely in it. Here, not on the recording's row, which the API gives out whole.
    addColumn(db, 'ALTER TABLE recording_folders ADD COLUMN recording_id INTEGER');
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN rule_id INTEGER');
    // #409 (Codex R2 on 1116 and its fix check, high): which rule's pass inserted a schedule, written in the same
    // transaction as the insert. A rule_id alone does not say so: before 1116, and on an older build after a rollback, a
    // rule could stamp its rule_id on a viewer's booking it found in the exact slot. Never backfilled (older rows have no
    // entry), dropped by the triggers below whenever a rule_id changes, and only counted while it names the row's present rule_id:
    // an unfollow (recordingRules.followsStopped) cancels only such rows. A table of its own, so no schedule row (and so
    // no answer the client sees) changes shape.
    db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_rule_made (
            schedule_id INTEGER PRIMARY KEY,
            rule_id INTEGER NOT NULL
        );
    `);
    // Codex check on 1121 (high): the database itself drops the entry whenever a schedule's rule_id changes or the row
    // goes, whoever writes it: an older build after a rollback too (a viewer's move clears rule_id; a later adoption
    // stamps it again, which must not make the row the rule's own once more). Only this build's insert and its keeper
    // hand-over (in one transaction) write an entry.
    ifTables(db, `
            CREATE TRIGGER IF NOT EXISTS schedule_rule_made_owner AFTER UPDATE OF rule_id ON scheduled_recordings
            WHEN NEW.rule_id IS NOT OLD.rule_id
            BEGIN DELETE FROM schedule_rule_made WHERE schedule_id = NEW.id; END;
            CREATE TRIGGER IF NOT EXISTS schedule_rule_made_gone AFTER DELETE ON scheduled_recordings
            BEGIN DELETE FROM schedule_rule_made WHERE schedule_id = OLD.id; END;
        `); /* a partial test db: with no entries an unfollow cancels nothing */
    // #458: the official game of a rule's booking that has no sport_game_id: a Test's day (rulePairing.noteFixture).
    // A table of its own, so an older build after a rollback ignores it.
    db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_fixture (
            schedule_id INTEGER PRIMARY KEY,
            game_id TEXT NOT NULL
        );
    `);
    // The bookings a viewer cancelled themselves, their own too (cancelScheduled's `byViewer`): a rule does not start one's
    // broadcast again (ruleCandidates.held). Older builds ignore the table.
    db.exec('CREATE TABLE IF NOT EXISTS schedule_viewer_no (schedule_id INTEGER PRIMARY KEY)');
    addColumn(db, 'ALTER TABLE schedule_viewer_no ADD COLUMN at INTEGER'); // when; null: before this was kept
    ifTables(db, `CREATE TRIGGER IF NOT EXISTS schedule_viewer_no_gone AFTER DELETE ON scheduled_recordings
            BEGIN DELETE FROM schedule_viewer_no WHERE schedule_id = OLD.id; END;`); /* a partial test db */
    // A rule's booking of a broadcast already on air (ruleCandidates.onAir): a join. It never costs a booking PigTV would make without
    // it: `joins`. `cut`: it ends before its listing does (a channel's block). Older builds ignore the table.
    db.exec('CREATE TABLE IF NOT EXISTS schedule_joined (schedule_id INTEGER PRIMARY KEY, cut INTEGER NOT NULL DEFAULT 0)');
    ifTables(db, `CREATE TRIGGER IF NOT EXISTS schedule_joined_gone AFTER DELETE ON scheduled_recordings
            BEGIN DELETE FROM schedule_joined WHERE schedule_id = OLD.id; END;`); /* a partial test db */
    // #644: the bookings of a programme the guide has no title for, whose title is only the words it is shown by (NO_TITLE). Older builds ignore the table.
    db.exec('CREATE TABLE IF NOT EXISTS schedule_untitled (schedule_id INTEGER PRIMARY KEY)');
    ifTables(db, `CREATE TRIGGER IF NOT EXISTS schedule_untitled_gone AFTER DELETE ON scheduled_recordings
            BEGIN DELETE FROM schedule_untitled WHERE schedule_id = OLD.id; END;`); /* a partial test db */
    // ... and whether a viewer has changed a rule's booking since (its start early or finish late): then no rule cancels it for its game's new date
    addColumn(db, 'ALTER TABLE schedule_rule_made ADD COLUMN changed INTEGER NOT NULL DEFAULT 0');
    ifTables(db, `CREATE TRIGGER IF NOT EXISTS schedule_fixture_gone AFTER DELETE ON scheduled_recordings
            BEGIN DELETE FROM schedule_fixture WHERE schedule_id = OLD.id; END;`); /* a partial test db */
    // 0276: 'partial' (a file being written) or 'published' (a finished file under its final name, not
    // yet recorded in the database): see recordingOwners.
    addColumn(db, "ALTER TABLE recording_cleanup ADD COLUMN kind TEXT NOT NULL DEFAULT 'partial'");
    // 0277: which file a 'published' (or withdrawn) row means - "<dev>:<ino>" when it was journalled.
    addColumn(db, 'ALTER TABLE recording_cleanup ADD COLUMN identity TEXT');
    // R6: the programme's image from the guide, found when the schedule is made.
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN image_url TEXT');
    // #198 (D-41 point 11): a 'team' rule's sport (catalogue name): the team's games in that sport's leagues.
    addColumn(db, 'ALTER TABLE recording_rules ADD COLUMN sport TEXT');
    // 1.16.0: a 'team' rule's ESPN team id and the league it was chosen in (the match name stays, display only): the
    // rule books the games of that id (ruleCandidates.teamCandidates). Additive: older builds ignore both and keep
    // matching by name. Filled for older rules by services/sportTeamIds.js where the name maps to one team.
    // espn_source: 'chosen' (a client picked that team: the rule books by the id) or 'migrated' (sportTeamIds.js inferred
    // it from the name: kept for the apps, the rule still books by name, so no later change of follows narrows it).
    for (const col of ['espn_id TEXT', 'espn_league TEXT', 'espn_source TEXT']) {
        addColumn(db, `ALTER TABLE recording_rules ADD COLUMN ${col}`);
    }
    // #234: a 'game' rule's ESPN game (C-R card id): that one game, scheduled once the guide lists it.
    addColumn(db, 'ALTER TABLE recording_rules ADD COLUMN game_id TEXT');
    // 1.4.3 item 19: a 'game' rule made from a followed team's ESPN schedule (a game the catalogue does not hold yet):
    // its start and league as the schedule gave them (null for a rule made from the catalogue, which is read instead).
    for (const col of ['game_start INTEGER', 'game_league TEXT']) {
        addColumn(db, `ALTER TABLE recording_rules ADD COLUMN ${col}`);
    }
    // #377: when a 'game' rule's game was first seen postponed (null: it is not): the rule waits for the new date
    // (gameRuleLife.gameRuleSpent). Additive: an older build ignores it.
    addColumn(db, 'ALTER TABLE recording_rules ADD COLUMN postponed_at INTEGER');
    // When a viewer last asked for a 'game' rule's game again (null: only when it was made): a join cancelled before that holds back nothing of it.
    addColumn(db, 'ALTER TABLE recording_rules ADD COLUMN asked_at INTEGER');
    // #377 (Codex round 2): a copy of each postponed game's rule, which a build before 1147 deletes 36 h after the old
    // date: put back once this build runs again (recordingRules.restorePostponed). Older builds ignore the table.
    db.exec('CREATE TABLE IF NOT EXISTS postponed_rules (game_id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    // #480: the guide id of the listing a schedule was made on (one stream can be listed under several); null: not known.
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN guide_id TEXT');
    // #12 (D-42): when someone chose this schedule over the ones it clashes with (null: never chosen).
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN chosen_at INTEGER');
    // #12 (0411): the schedule this one lost its clash to, kept while it waits so the hold outlasts the winner's own
    // window (released by choosing this one, or the winner being cancelled, deleted or never starting).
    addColumn(db, 'ALTER TABLE scheduled_recordings ADD COLUMN clash_winner INTEGER');

    // D-97: what the guide listed around a booking's programme when it last had it at its time (recordingGuideStart). Its own
    // table: a schedule's row is given out whole. Older builds ignore it.
    db.exec(`CREATE TABLE IF NOT EXISTS schedule_airing (schedule_id INTEGER PRIMARY KEY, note TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS schedule_airing_gone AFTER DELETE ON scheduled_recordings BEGIN DELETE FROM schedule_airing WHERE schedule_id = OLD.id; END;`);
    // #625: the game a guide booking's listing seems to be of, for its end alone (recordingGameLink). Never in sport_game_id or schedule_fixture: those say
    // that the game is booked. `start`: the time it was found at; at another time it says nothing (an older build moves a booking without knowing of this).
    db.exec(`CREATE TABLE IF NOT EXISTS schedule_end_game (schedule_id INTEGER PRIMARY KEY, game_id TEXT NOT NULL, start INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS schedule_end_game_gone AFTER DELETE ON scheduled_recordings BEGIN DELETE FROM schedule_end_game WHERE schedule_id = OLD.id; END;`);

    // #217: the fixture game a schedule records (the score collector's id: a team rule's game, or a client's `gameId`),
    // and where it stops instead of program_end + post-buffer while that game runs past it (recordingGuideEnd.eventStop);
    // both NULL for every schedule before 0434 and every non-sport one.
    for (const col of ['sport_game_id TEXT', 'event_stop INTEGER']) {
        addColumn(db, `ALTER TABLE scheduled_recordings ADD COLUMN ${col}`);
    }

    // 1.3.1 (C-M `teams`): a recorded game's two sides, saved from the score catalogue while it still holds the game, so
    // the recording keeps its teams and badges after the catalogue prunes it (8 days). A new table: older builds ignore it.
    db.exec(`CREATE TABLE IF NOT EXISTS sport_game_teams (game_id TEXT PRIMARY KEY, teams TEXT NOT NULL, saved_at INTEGER NOT NULL)`);
    // #448 (3.15.0): a recorded game's league (the C-R card's) and its sides' colours, kept so a recording keeps its
    // competition, line art and team colours after the catalogue prunes the game. Its own table (Codex 3.15.0 round 1):
    // older builds rewrite sport_game_teams without them, and never touch this one, so a rollback loses nothing.
    db.exec(`CREATE TABLE IF NOT EXISTS sport_game_meta (game_id TEXT PRIMARY KEY, league TEXT, sides TEXT NOT NULL, saved_at INTEGER NOT NULL)`);

    // #345: a recording keeps its schedule's game (the schedule can be dismissed, the recording survives). One-time and
    // idempotent: fills only the rows that have none; after both columns exist. Fail-safe (some tests open a partial db).
    try {
        db.exec(`UPDATE recordings SET sport_game_id = (SELECT s.sport_game_id FROM scheduled_recordings s WHERE s.id = recordings.scheduled_id)
            WHERE sport_game_id IS NULL AND scheduled_id IS NOT NULL`);
    } catch (e) { /* not there yet: the next open fills it */ }

    // Padding is a number everywhere: SQLite keeps a text it cannot read whole ("5 minutes", from an older Settings value), which
    // its own sums took as 5 and the server's as not a number, so that recording never started.
    for (const col of ['pre_buffer_min', 'post_buffer_min']) db.exec(`UPDATE scheduled_recordings SET ${col} = CAST(${col} AS NUMERIC) WHERE typeof(${col}) = 'text'`);

    // Pending schedules only: a completed or cancelled one never resolves again,
    // and rewriting history would be dishonest about what was recorded.
    try {
        const filled = db.prepare(`
            UPDATE scheduled_recordings SET channel_stable_id = (
                SELECT p.stable_id FROM playlist_items p
                WHERE p.source_id = scheduled_recordings.source_id
                  AND p.item_id = scheduled_recordings.channel_item_id
                  AND p.type = 'live' LIMIT 1
            )
            WHERE channel_stable_id IS NULL AND status IN ('scheduled', 'waiting')
        `).run().changes;
        if (filled) console.log(`[Recordings] Pointed ${filled} pending schedule(s) at a channel identity`);
    } catch (e) {
        // playlist_items may not exist yet on a first run; the next start fills them.
    }

    initialized = true;
    console.log('[Recordings] Schema initialized');
}

// Lets a test re-run the schema step, which is what a restart does.
function __resetInitForTests() { initialized = false; }

function row<T>(x: T): NonNullable<T> | null { return x || null; }

/** `s` is a join (schedule_joined): not cancelled, nor chosen by a viewer. */
export const JOINED = "(s.chosen_at IS NULL AND s.status <> 'cancelled' AND EXISTS (SELECT 1 FROM schedule_joined j WHERE j.schedule_id = s.id))";

/** Why a recording ended when appdata was filling up (recordingEngine.enforceFreeSpaceDuringRecording). */
export const LOW_SPACE = 'free space in appdata ran low';
/** `s` was ended by the server for that: nobody's word on what it recorded (#598). */
export const NO_ROOM = `(s.status IN ('completed', 'failed') AND COALESCE(s.error, '') LIKE '%: ${LOW_SPACE}%')`;

const scheduled = {
    create(data: NewSchedule, joined: { cut: boolean } | null = null): ScheduledRow {
        const db = getDb();
        initSchema();
        const stmt = db.prepare(`
            INSERT INTO scheduled_recordings
                (title, description, source_id, channel_item_id, channel_name, channel_logo,
                 program_start, program_end, pre_buffer_min, post_buffer_min, status, created_by, created_at,
                 channel_stable_id, guide_id, rule_id)
            VALUES (@title, @description, @source_id, @channel_item_id, @channel_name, @channel_logo,
                    @program_start, @program_end, CAST(@pre_buffer_min AS NUMERIC), CAST(@post_buffer_min AS NUMERIC), 'scheduled', @created_by, @created_at,
                    @channel_stable_id, @guide_id, @rule_id)
        `);
        // Resolved by the caller, which knows how to read the composite id the web
        // app sends; defaulted here so better-sqlite3 never sees a missing parameter.
        // #409: a rule's pass passes its rule_id: the row is the rule's, and made by it (schedule_rule_made), in one go.
        const ruleId = Number.isInteger(data.rule_id) ? data.rule_id : null;
        const info = db.transaction(() => {
            const made = stmt.run({ channel_stable_id: null, guide_id: null, ...data, rule_id: ruleId });
            if (ruleId !== null) {
                db.prepare('INSERT OR REPLACE INTO schedule_rule_made (schedule_id, rule_id) VALUES (?, ?)').run(made.lastInsertRowid, ruleId);
            }
            if (joined) db.prepare('INSERT OR REPLACE INTO schedule_joined (schedule_id, cut) VALUES (?, ?)').run(made.lastInsertRowid, joined.cut ? 1 : 0);
            return made;
        })();
        return this.getById(info.lastInsertRowid)!;
    },

    getById(id: Id): ScheduledRow | null {
        const db = getDb();
        initSchema(); // a fresh database has no table until this has run once
        return row(db.prepare<unknown[], ScheduledRow>('SELECT * FROM scheduled_recordings WHERE id = ?').get(id));
    },

    // Everything a person would call "coming up or in progress". 'waiting' belongs here: it is
    // a recording that is due but held back because someone is watching on the provider's only
    // stream. Leaving it out made it vanish from the list at exactly the moment it mattered, and
    // left nothing to cancel.
    listUpcoming(): ScheduledRow[] {
        const db = getDb();
        return db.prepare<unknown[], ScheduledRow>(`
            SELECT * FROM scheduled_recordings
            WHERE status IN ('scheduled', 'recording', 'waiting')
            ORDER BY program_start ASC
        `).all();
    },

    listAll(): ScheduledRow[] {
        const db = getDb();
        initSchema(); // a fresh database has no table until this has run once
        return db.prepare<unknown[], ScheduledRow>(`SELECT * FROM scheduled_recordings ORDER BY program_start DESC LIMIT 500`).all();
    },

    /** How many bookings on a provider's channels are still to record, or are recording now: not cancelled, not over. */
    countPending(sourceId: number | string, nowMs = Date.now()): number {
        initSchema();
        return getDb().prepare<[number], ScheduledRow>("SELECT * FROM scheduled_recordings WHERE source_id = ? AND COALESCE(cancelling, 0) = 0 AND status IN ('scheduled', 'waiting', 'recording')")
            .all(Number(sourceId)).filter(s => s.status === 'recording' || recordingWindow(s).floor >= nowMs).length;
    },

    /** The official game a schedule is booked for: linked to it, or (a Test's day: a rule's) noted beside it. */
    gameOf(schedule: Pick<ScheduledRow, 'id' | 'sport_game_id'>): string | null {
        return schedule.sport_game_id || getDb().prepare<[number], { game_id: string }>('SELECT game_id FROM schedule_fixture WHERE schedule_id = ?').get(schedule.id)?.game_id || null;
    },

    /** #625: the game a guide booking's end follows, or null. A guess from its listing: only recordingGuideEnd asks, never what looks for the game's booking (gameOf). */
    endGameOf(schedule: Pick<ScheduledRow, 'id' | 'program_start'>): string | null {
        return getDb().prepare<[number, number], { game_id: string }>('SELECT game_id FROM schedule_end_game WHERE schedule_id = ? AND start = ?').get(schedule.id, schedule.program_start)?.game_id ?? null;
    },
    setEndGame(schedule: Pick<ScheduledRow, 'id' | 'program_start'>, gameId: string): void {
        getDb().prepare('INSERT OR REPLACE INTO schedule_end_game (schedule_id, game_id, start) VALUES (?, ?, ?)').run(schedule.id, gameId, schedule.program_start);
    },
    clearEndGame(id: number): void {
        getDb().prepare('DELETE FROM schedule_end_game WHERE schedule_id = ?').run(id);
    },

    /** Whether a viewer chose a booking in a clash, or changed the times of one a rule made: no rule cancels it for its game's new time (#458). */
    isKept(id: number): boolean {
        return Boolean(getDb().prepare('SELECT 1 FROM scheduled_recordings s LEFT JOIN schedule_rule_made m ON m.schedule_id = s.id WHERE s.id = ? AND (s.chosen_at IS NOT NULL OR m.changed = 1)').get(id));
    },

    /** The joins (schedule_joined) not over yet. One a viewer chose is a booking like any other. */
    joins(): Set<number> {
        initSchema();
        return new Set(getDb().prepare<[], { id: number }>("SELECT s.id FROM schedule_joined j JOIN scheduled_recordings s ON s.id = j.schedule_id WHERE s.status IN ('scheduled', 'waiting', 'recording') AND s.chosen_at IS NULL").all().map(r => r.id));
    },

    /** Whether a booking is a join, over or not; not one that was cancelled: that was somebody's word on the game. */
    isJoin(id: number): boolean {
        return Boolean(getDb().prepare(`SELECT 1 FROM scheduled_recordings s WHERE s.id = ? AND ${JOINED}`).get(id));
    },

    /** #644: its programme has no title in the guide; what it is called is no programme's name. */
    setUntitled(id: number): void {
        getDb().prepare('INSERT OR IGNORE INTO schedule_untitled (schedule_id) VALUES (?)').run(id);
    },
    isUntitled(id: number): boolean {
        return Boolean(getDb().prepare('SELECT 1 FROM schedule_untitled WHERE schedule_id = ?').get(id));
    },

    /** #598: whether the server ended it for lack of space. */
    ranOutOfRoom(id: number): boolean {
        return Boolean(getDb().prepare(`SELECT 1 FROM scheduled_recordings s WHERE s.id = ? AND ${NO_ROOM}`).get(id));
    },

    /** A viewer asked for it themselves: no join any more, and it goes on for the minutes after the end they asked for (`post`). -> whether it was to end before its listing (`cut`). */
    unjoin(id: number, post = 0): boolean {
        if (this.isJoin(id)) getDb().prepare('UPDATE scheduled_recordings SET post_buffer_min = MAX(COALESCE(post_buffer_min, 0), ?) WHERE id = ?').run(post, id);
        return getDb().prepare<[number], { cut: number }>('DELETE FROM schedule_joined WHERE schedule_id = ? RETURNING cut').get(id)?.cut === 1;
    },

    /** Schedule id -> the sport game it records (#345), for the schedules that have one. */
    gameIds(): Map<number, string> {
        const db = getDb();
        initSchema();
        return new Map(db.prepare<[], { id: number; sport_game_id: string }>('SELECT id, sport_game_id FROM scheduled_recordings WHERE sport_game_id IS NOT NULL').all().map(r => [r.id, r.sport_game_id]));
    },

    /** Pending schedules, the earliest start first, those held back last: a reader judges their windows (recordingWindow). */
    listPending(): ScheduledRow[] {
        return getDb().prepare<unknown[], ScheduledRow>("SELECT * FROM scheduled_recordings WHERE status IN ('scheduled', 'waiting') ORDER BY status, program_start, id").all();
    },

    // Schedules due to start (their start-early counted) that haven't started yet, never one being cancelled.
    // 'waiting' is included deliberately: a recording held back because a viewer
    // is using the provider's only stream must be retried on every tick, which
    // is what makes it start the moment playback stops.
    findDueToStart(nowMs: number): ScheduledRow[] {
        return this.listPending().filter(s => !s.cancelling && recordingWindow(s).startsAt <= nowMs);
    },

    // Schedules whose padded guide end passed without ever starting (e.g. server
    // was off, or a viewer never released the stream): `floor`, since only a running one has an event stop
    findMissed(nowMs: number): ScheduledRow[] {
        return this.listPending().filter(s => recordingWindow(s).floor < nowMs);
    },

    // 0156: missed/failed schedules stay visible for a while after the fact
    // (GET /api/recordings/scheduled?include=recent) instead of simply vanishing
    // the moment their window passes - which is what made schedule #3's failure
    // invisible in both UIs until Mark went looking in docker logs.
    findRecentProblems(sinceMs: number): ScheduledRow[] {
        const db = getDb();
        return db.prepare<unknown[], ScheduledRow>(`
            SELECT * FROM scheduled_recordings
            WHERE status IN ('missed', 'failed')
              AND program_end >= ?
            ORDER BY program_end DESC
        `).all(sinceMs);
    },

    /**
     * The active schedule of the programme starting then on this channel, or null. The channel goes by its identity
     * (`stableId`) when known, its list position only for a row that has none (as findCancellingFor): a provider that
     * reorders its list gives one channel's old position to another, whose booking is not this one's.
     */
    findByProgram(sourceId: number, channelItemId: string, programStart: number, stableId: string | null = null): ScheduledRow | null {
        const db = getDb();
        return row(db.prepare<unknown[], ScheduledRow>(`
            SELECT * FROM scheduled_recordings
            WHERE source_id = ? AND program_start = ?
              AND ${stableId ? '(channel_stable_id = ? OR (channel_stable_id IS NULL AND channel_item_id = ?))' : 'channel_item_id = ?'}
              AND status IN ('scheduled', 'recording', 'waiting') AND COALESCE(cancelling, 0) = 0
            ORDER BY id LIMIT 1
        `).get(sourceId, programStart, ...(stableId ? [stableId, channelItemId] : [channelItemId])));
    },

    /** #329: the active schedule of a fixture game (the oldest, should there ever be two), or null. */
    /**
     * #329: the game's active schedule, or null. #347 (Codex, high): with the airing's window (`start`, `end`), only one
     * whose airing overlaps it: another day of a multi-day match (a cricket Test) is its own schedule, while the same
     * airing on another channel is still the same. The airing is the guide slot it was made for (`program_end_original`
     * once recordingGuideEnd has moved the end; an event stop is never part of it), so a recording's extension does not
     * swallow a separately listed airing that starts inside it. With a window a join does not count either: the airing is
     * booked as if it were not there.
     */
    findActiveByGame(gameId: string, start: number | null = null, end: number | null = null, excludeId: number | null = null, notOf: ((gameId: string, start: number, end: number) => boolean) | null = null): ScheduledRow | null {
        initSchema();
        const windowed = Number.isFinite(start) && Number.isFinite(end) && end! > start!;
        const params = [gameId, ...(windowed ? [end, start] : []), ...(excludeId != null ? [excludeId] : [])];
        return row(getDb().prepare<unknown[], ScheduledRow>(`
            SELECT * FROM scheduled_recordings s
            WHERE sport_game_id = ? AND status IN ('scheduled', 'recording', 'waiting') AND COALESCE(cancelling, 0) = 0
              ${windowed ? `AND program_start < ? AND COALESCE(program_end_original, program_end) > ? AND NOT ${JOINED}` : ''}
              ${excludeId != null ? 'AND id != ?' : ''}
            ORDER BY id
        `).all(...params).find(s => !notOf?.(gameId, s.program_start, s.program_end_original ?? s.program_end)));
    },

    /**
     * #347 (Codex, Apple batch sign-off): a schedule of this airing whose cancel is under way (still scheduled, waiting or
     * recording, `cancelling` set), or null: the game's (`gameId`, its guide slot overlapping start..end), or the same
     * channel (its identity when known, else its item) and start.
     */
    findCancellingFor({ gameId = null, start, end, sourceId, channelItemId, stableId = null }: { gameId?: string | null; start: number; end: number; sourceId: number; channelItemId: string; stableId?: string | null }): ScheduledRow | null {
        initSchema();
        const base = `SELECT * FROM scheduled_recordings WHERE status IN ('scheduled', 'recording', 'waiting') AND COALESCE(cancelling, 0) = 1`;
        const game = gameId && Number.isFinite(start) && Number.isFinite(end) && end > start
            ? getDb().prepare<unknown[], ScheduledRow>(`${base} AND sport_game_id = ? AND program_start < ? AND COALESCE(program_end_original, program_end) > ? ORDER BY id LIMIT 1`).get(gameId, end, start)
            : null;
        if (game) return row(game);
        return row(getDb().prepare<unknown[], ScheduledRow>(`${base} AND source_id = ? AND program_start = ?
              AND ${stableId ? '(channel_stable_id = ? OR (channel_stable_id IS NULL AND channel_item_id = ?))' : 'channel_item_id = ?'} ORDER BY id LIMIT 1`)
            .get(sourceId, start, ...(stableId ? [stableId, channelItemId] : [channelItemId])));
    },

    /** #347: mark (or clear) a schedule's cancel as under way; true when the row was there to mark. */
    setCancelling(id: number, on: boolean): boolean {
        initSchema();
        return getDb().prepare('UPDATE scheduled_recordings SET cancelling = ? WHERE id = ?').run(on ? 1 : null, id).changes > 0;
    },

    /** A viewer cancels it (`on`), or that failed. */
    setViewerNo(id: number, on: boolean): void {
        if (on) getDb().prepare('INSERT INTO schedule_viewer_no (schedule_id, at) VALUES (?, ?) ON CONFLICT (schedule_id) DO UPDATE SET at = excluded.at').run(id, Date.now());
        else getDb().prepare('DELETE FROM schedule_viewer_no WHERE schedule_id = ?').run(id);
    },

    setStatus(id: number, status: ScheduleStatus, extra: StatusExtra = {}): ScheduledRow | null {
        const db = getDb();
        const fields = ['status = @status'];
        const params = { id, status, ...extra };
        if ('recording_id' in extra) fields.push('recording_id = @recording_id');
        if ('error' in extra) fields.push('error = @error');
        if ('clash_winner' in extra) fields.push('clash_winner = @clash_winner');
        db.prepare(`UPDATE scheduled_recordings SET ${fields.join(', ')} WHERE id = @id`).run(params);
        return this.getById(id);
    },

    /**
     * #347 (Codex): the scheduler's write: only while the schedule is still pending (`scheduled` or `waiting`) and not being
     * cancelled, so a tick that awaited meanwhile never revives a cancelled schedule. -> the row, or null when not written.
     */
    setStatusIfPending(id: number, status: ScheduleStatus, extra: StatusExtra = {}): ScheduledRow | null {
        const fields = ['status = @status'];
        if ('error' in extra) fields.push('error = @error');
        if ('clash_winner' in extra) fields.push('clash_winner = @clash_winner');
        const changed = getDb().prepare(`UPDATE scheduled_recordings SET ${fields.join(', ')} WHERE id = @id
            AND status IN ('scheduled', 'waiting') AND COALESCE(cancelling, 0) = 0`).run({ id, status, ...extra }).changes;
        return changed ? this.getById(id) : null;
    },

    /** #347: schedules whose cancel was under way (a restart finds them so when it did not finish). */
    listCancelling(): ScheduledRow[] {
        initSchema();
        return getDb().prepare<unknown[], ScheduledRow>('SELECT * FROM scheduled_recordings WHERE cancelling IS NOT NULL AND cancelling != 0').all();
    },

    clearCancelling(): void {
        getDb().prepare('UPDATE scheduled_recordings SET cancelling = NULL WHERE cancelling IS NOT NULL').run();
    },

    /** #12 (D-42): this schedule wins its clashes from now on (the latest choice wins). */
    choose(id: number, at = Date.now()): ScheduledRow | null {
        getDb().prepare('UPDATE scheduled_recordings SET chosen_at = ?, clash_winner = NULL WHERE id = ?').run(at, id);
        return this.getById(id);
    },

    /** 0207: a failed or missed schedule removed from "Recent problems". */
    delete(id: number): void {
        const db = getDb();
        initSchema();
        // #345: a game linked to the schedule after its recording started is only on the schedule: copy it to the recordings
        // that have none before the schedule goes, in the same transaction
        db.transaction(() => {
            db.prepare(`UPDATE recordings SET sport_game_id = (SELECT s.sport_game_id FROM scheduled_recordings s WHERE s.id = ?)
                WHERE scheduled_id = ? AND sport_game_id IS NULL`).run(id, id);
            db.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(id);
        })();
    },

    // Recordings still marked in-flight from a previous process lifetime
    findActive(): ScheduledRow[] {
        const db = getDb();
        initSchema();
        return db.prepare<unknown[], ScheduledRow>(`
            SELECT * FROM scheduled_recordings
            WHERE status = 'recording'
            ORDER BY program_start ASC
        `).all();
    },

    findOrphanedRecording(): ScheduledRow[] {
        const db = getDb();
        return db.prepare<unknown[], ScheduledRow>(`SELECT * FROM scheduled_recordings WHERE status = 'recording'`).all();
    }
};

const recordings = {
    setAdDetectStatus(id: number, status: string, error: string | null = null): void {
        const db = getDb();
        initSchema();
        db.prepare('UPDATE recordings SET ad_detect_status = ?, ad_detect_error = ? WHERE id = ?')
            .run(status, error, id);
    },

    /** Waiting for break detection: new ones first, then those that failed fewer than `maxTries` times and are due again. */
    findPendingAdDetection(now = Date.now(), maxTries = 3): RecordingRow[] {
        const db = getDb();
        initSchema();
        return db.prepare<unknown[], RecordingRow>(`
            SELECT r.* FROM recordings r LEFT JOIN ad_detect_tries t ON t.recording_id = r.id
            WHERE r.status = 'completed' AND (r.ad_detect_status = 'pending'
                OR (r.ad_detect_status IN ('failed', 'unavailable') AND COALESCE(t.tries, 0) < ? AND COALESCE(t.retry_at, 0) <= ?))
            ORDER BY r.ad_detect_status = 'pending' DESC, r.ended_at ASC
        `).all(maxTries, now);
    },

    adDetectTries(id: number): number {
        const db = getDb();
        initSchema();
        return db.prepare<[number], { tries: number }>('SELECT tries FROM ad_detect_tries WHERE recording_id = ?').get(id)?.tries ?? 0;
    },

    setAdDetectTries(id: number, tries: number, retryAt = 0): void {
        const db = getDb();
        initSchema();
        db.prepare('INSERT OR REPLACE INTO ad_detect_tries (recording_id, tries, retry_at) VALUES (?, ?, ?)').run(id, tries, retryAt);
    },

    replaceMarkers(recordingId: number, markers: { startMs: number; endMs: number; type?: string }[], source = 'comskip'): void {
        const db = getDb();
        initSchema();
        const now = Date.now();
        const wipe = db.prepare('DELETE FROM recording_markers WHERE recording_id = ?'); // whichever detector found the old ones
        const add = db.prepare(`
            INSERT INTO recording_markers (recording_id, start_ms, end_ms, type, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        // One transaction: a half-replaced marker set would have the player
        // skipping into the middle of the programme.
        db.transaction(() => {
            wipe.run(recordingId);
            for (const m of markers) {
                add.run(recordingId, m.startMs, m.endMs, m.type || 'ad', source, now);
            }
        })();
    },

    getMarkers(recordingId: number): Marker[] {
        const db = getDb();
        initSchema();
        return db.prepare<[number], Marker>(`
            SELECT id, start_ms, end_ms, type, source
            FROM recording_markers WHERE recording_id = ? ORDER BY start_ms ASC
        `).all(recordingId);
    },

    /**
     * 0177: this part stopped before the programme did (its provider died and the
     * recording continued in the next part). Partial, with a note saying so; the
     * missing span at its start, if any, is kept.
     */
    markEndedEarly(id: number, note: string | null): void {
        const db = getDb();
        initSchema();
        db.prepare('UPDATE recordings SET is_partial = 1, missed_start_ms = COALESCE(missed_start_ms, 0), error = ? WHERE id = ?')
            .run(note || null, id);
    },

    /** 0177: the recording moved to another provider before it had recorded anything. */
    setProvider(id: number, providerId: number | null | undefined): void {
        const db = getDb();
        initSchema();
        db.prepare('UPDATE recordings SET provider_id = ? WHERE id = ?').run(providerId ?? null, id);
    },

    /** 0177: every recording (part) made for a schedule, first part first. */
    listBySchedule(scheduledId: number): RecordingRow[] {
        const db = getDb();
        initSchema();
        return db.prepare<unknown[], RecordingRow>('SELECT * FROM recordings WHERE scheduled_id = ? ORDER BY id ASC').all(scheduledId);
    },

    /** Not the whole programme; `missedStartMs` 0 (it was cut short) keeps the late start already noted. */
    markPartial(id: number, missedStartMs: number): void {
        const db = getDb();
        initSchema();
        db.prepare('UPDATE recordings SET is_partial = 1, missed_start_ms = MAX(COALESCE(missed_start_ms, 0), ?) WHERE id = ?')
            .run(Math.max(0, Math.round(missedStartMs)), id);
    },

    /**
     * 0192 (audit R06). `attempt` counts a fresh try; `error` is replaced, not kept,
     * so a recording that succeeds on its second attempt stops showing the first's.
     */
    setNativeStatus(id: number, status: string, { error = null, attempt = false }: { error?: string | null; attempt?: boolean } = {}): void {
        const db = getDb();
        initSchema();
        db.prepare(`
            UPDATE recordings
            SET native_status = ?, native_error = ?,
                native_attempts = COALESCE(native_attempts, 0) + ?
            WHERE id = ?
        `).run(status, error, attempt ? 1 : 0, id);
    },

    /**
     * R16: the preparation queue at a glance - rows per native_status, and the most recent
     * error among the failed ones. Read-only; never a path (the error text is trimmed).
     */
    nativeQueueSummary() {
        const db = getDb();
        initSchema();
        const counts: Record<string, number> = { pending: 0, preparing: 0, ready: 0, failed: 0 };
        for (const r of db.prepare<[], { s: string; n: number }>(`SELECT native_status AS s, COUNT(*) AS n FROM recordings WHERE native_status IS NOT NULL GROUP BY native_status`).all()) {
            if (r.s in counts) counts[r.s] = r.n;
        }
        const failed = db.prepare<[], { id: number; title: string; error: string }>(`
            SELECT id, title, native_error AS error FROM recordings
            WHERE native_status = 'failed' AND native_error IS NOT NULL
            ORDER BY COALESCE(ended_at, 0) DESC LIMIT 1
        `).get();
        return { counts, lastError: failed ? { id: failed.id, title: failed.title, error: String(failed.error).slice(0, 300) } : null };
    },

    /** Waiting to be prepared, the most recently finished first: the likeliest to be watched next. */
    findPendingNative(): RecordingRow[] {
        const db = getDb();
        initSchema();
        return db.prepare<unknown[], RecordingRow>(`
            SELECT * FROM recordings
            WHERE status = 'completed' AND native_status = 'pending'
            ORDER BY ended_at DESC
        `).all();
    },

    /**
     * Queue every finished recording that has never been through preparation -
     * the library recorded before 0192. Returns how many were queued.
     */
    /** 0203: this recording was prepared the current way. */
    setNativeVersion(id: number, version: number): void {
        const db = getDb();
        initSchema();
        db.prepare('UPDATE recordings SET native_version = ? WHERE id = ?').run(version, id);
    },

    /** 0203: prepared before 0203 and still in its original .mkv: the MP4 beside it has copied audio. */
    findOldPreparedWithOriginal(): RecordingRow[] {
        const db = getDb();
        initSchema();
        return db.prepare<unknown[], RecordingRow>(`
            SELECT * FROM recordings
            WHERE status = 'completed' AND native_status = 'ready' AND native_version IS NULL
              AND lower(file_path) LIKE '%.mkv'
        `).all();
    },

    queueNativeBackfill(): number {
        const db = getDb();
        initSchema();
        return db.prepare(`
            UPDATE recordings SET native_status = 'pending'
            WHERE status = 'completed' AND native_status IS NULL
        `).run().changes;
    },

    /**
     * After a restart nothing is preparing any more: what was mid-way goes back in the queue. Compression was removed
     * (22 Dec 2026): a row an older version left waiting is no longer waiting for anything. Returns the rows whose
     * compression was cut short: they stay 'running' until what that encode left behind is gone (compressionCleared).
     */
    requeueInterrupted(): RecordingRow[] {
        const db = getDb();
        initSchema();
        const compressing = db.prepare<unknown[], RecordingRow>(`SELECT * FROM recordings WHERE compress_status = 'running'`).all();
        db.prepare(`UPDATE recordings SET compress_status = NULL WHERE compress_status = 'pending'`).run();
        db.prepare(`UPDATE recordings SET native_status = 'pending' WHERE native_status = 'preparing'`).run();
        return compressing;
    },

    /** Nothing of a compression that was cut short is left on disk. */
    compressionCleared(id: number): void {
        getDb().prepare(`UPDATE recordings SET compress_status = NULL WHERE id = ? AND compress_status = 'running'`).run(id);
    },

    create(data: NewRecording): RecordingRow {
        const db = getDb();
        initSchema();
        const stmt = db.prepare(`
            INSERT INTO recordings
                (scheduled_id, title, channel_name, channel_logo, source_id, channel_item_id,
                 file_path, started_at, status, provider_id, part, sport_game_id)
            VALUES (@scheduled_id, @title, @channel_name, @channel_logo, @source_id, @channel_item_id,
                    @file_path, @started_at, 'recording', @provider_id, @part,
                    -- #345: every part and continuation carries its schedule's game
                    (SELECT s.sport_game_id FROM scheduled_recordings s WHERE s.id = @scheduled_id))
        `);
        const info = stmt.run({ provider_id: null, part: null, ...data });
        return this.getById(info.lastInsertRowid)!;
    },

    getById(id: Id): RecordingRow | null {
        const db = getDb();
        initSchema(); // a fresh database has no table until this has run once
        return row(db.prepare<unknown[], RecordingRow>('SELECT * FROM recordings WHERE id = ?').get(id));
    },

    /** R3: set any of a segmented recording's columns (names from a fixed list, never the caller's). */
    setSegmentFields(id: number, fields: SegmentFields): void {
        const allowed = ['image_url', 'file_path', 'work_dir', 'segment_state', 'segment_name', 'segment_folder', 'segment_attempts',
            'segment_keep', 'segment_original', 'segment_parts', 'status', 'ended_at', 'file_size_bytes', 'duration_sec', 'error'];
        const keys = Object.keys(fields).filter(k => allowed.includes(k));
        if (keys.length === 0) return;
        getDb().prepare(`UPDATE recordings SET ${keys.map(k => `${k} = @${k}`).join(', ')} WHERE id = @id`)
            .run({ ...Object.fromEntries(keys.map(k => [k, fields[k as keyof SegmentFields] === undefined ? null : fields[k as keyof SegmentFields]])), id });
    },

    /** R4-D1 (0256): kept, done, and no published original recorded - left by 0227-0242 (see recordingSegments). */
    findUnprovenOriginals(): RecordingRow[] {
        initSchema();
        return getDb().prepare<unknown[], RecordingRow>(`SELECT * FROM recordings WHERE segment_keep IS NOT NULL AND segment_state = 'done'
            AND segment_original IS NULL AND file_path IS NOT NULL AND file_path <> '' ORDER BY id ASC`).all();
    },

    /** R3: segmented recordings that still have work in appdata to finish or move, oldest first. */
    findSegmentWork(): RecordingRow[] {
        initSchema();
        return getDb().prepare<unknown[], RecordingRow>(`SELECT * FROM recordings WHERE work_dir IS NOT NULL AND segment_state IN ('finishing', 'moving')
            ORDER BY ended_at ASC, id ASC`).all();
    },

    /** #580: the identity of a work folder this database made. A number alone can be given out again after a restore. */
    noteFolder(identity: string): void {
        initSchema();
        getDb().prepare('INSERT OR IGNORE INTO recording_folders (identity) VALUES (?)').run(identity);
    },
    knowsFolder(identity: string): boolean {
        initSchema();
        return !!getDb().prepare('SELECT 1 FROM recording_folders WHERE identity = ?').get(identity);
    },
    /** Its folder has no mark that counts: until it has one, the number alone says whose it is. */
    folderUnmarked(id: number): void {
        initSchema();
        getDb().prepare('UPDATE recording_folders SET recording_id = NULL WHERE recording_id = ?').run(id);
    },
    /** The mark is in the recording's folder: from here a folder of its number without it is another's. */
    folderMarked(identity: string, id: number): void {
        getDb().prepare('UPDATE recording_folders SET recording_id = ? WHERE identity = ?').run(id, identity);
    },
    /**
     * Is a folder with this mark (null: none) the recording's own? One marked before the recording was noted beside the mark (or whose
     * note was not written) is, when this database made the mark: it gives a number out once. No mark: unless its own has one,
     * it was made by a build before the marks, and its number is all there is to go by.
     */
    ownsFolder(id: number, identity: string | null): boolean {
        initSchema();
        if (!identity) return !getDb().prepare('SELECT 1 FROM recording_folders WHERE recording_id = ?').get(id);
        const mark = getDb().prepare<[string], { recording_id: number | null }>('SELECT recording_id FROM recording_folders WHERE identity = ?').get(identity);
        return !!mark && (mark.recording_id === null || mark.recording_id === id);
    },

    /** The highest number a recording was ever given in this database; deleting one never gives its number out again. */
    lastId(): number {
        initSchema();
        return getDb().prepare<[], { seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'recordings'").get()?.seq ?? 0;
    },

    /** R3: every recording that still has a folder in appdata (for Status and the startup check). */
    findWithWorkDir(): RecordingRow[] {
        initSchema();
        return getDb().prepare<unknown[], RecordingRow>('SELECT * FROM recordings WHERE work_dir IS NOT NULL ORDER BY id ASC').all();
    },

    listAll(): RecordingRow[] {
        const db = getDb();
        initSchema(); // a fresh database has no table until this has run once
        return db.prepare<unknown[], RecordingRow>(`SELECT * FROM recordings ORDER BY started_at DESC LIMIT 500`).all();
    },

    finish(id: number, { status, ended_at, file_size_bytes, duration_sec, error }: { status: string; ended_at: number | null; file_size_bytes?: number | null; duration_sec?: number | null; error?: string | null }): RecordingRow | null {
        const db = getDb();
        initSchema(); // a fresh database has no table until this has run once
        db.prepare(`
            UPDATE recordings
            SET status = @status, ended_at = @ended_at, file_size_bytes = @file_size_bytes,
                duration_sec = @duration_sec, error = @error
            WHERE id = @id
        `).run({ id, status, ended_at, file_size_bytes: file_size_bytes ?? null, duration_sec: duration_sec ?? null, error: error ?? null });
        return this.getById(id);
    },

    delete(id: number): void {
        const db = getDb();
        initSchema(); // a fresh database has no table until this has run once
        db.transaction(() => {
            db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
            // 0207: nobody can resume a recording that is gone.
            db.prepare('DELETE FROM recording_positions WHERE recording_id = ?').run(id);
            db.prepare('DELETE FROM recording_markers WHERE recording_id = ?').run(id);
            db.prepare('DELETE FROM ad_detect_tries WHERE recording_id = ?').run(id);
        })();
    },

    // --- 0207: per-login resume position --------------------------------

    /** The stored position as the API shape, or null when this login has none. */
    getPosition(recordingId: number, userId: UserId): Position | null {
        const db = getDb();
        initSchema();
        const r = db.prepare<[number, string], PositionRow>('SELECT position_sec, watched, updated_at FROM recording_positions WHERE recording_id = ? AND user_id = ?')
            .get(recordingId, String(userId));
        return r ? { position_sec: r.position_sec, watched: !!r.watched, updated_at: r.updated_at } : null;
    },

    /** Last write wins. Returns the stored row in the API shape. */
    setPosition(recordingId: number, userId: UserId, positionSec: number, watched: boolean): Position {
        const db = getDb();
        initSchema();
        const now = Date.now();
        db.prepare(`
            INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(recording_id, user_id) DO UPDATE SET
                position_sec = excluded.position_sec, watched = excluded.watched, updated_at = excluded.updated_at
        `).run(recordingId, String(userId), positionSec, watched ? 1 : 0, now);
        return { position_sec: positionSec, watched: !!watched, updated_at: now };
    },

    /** 1046: only the watched flag, keeping the stored position (0 when there is none), in one statement. */
    setWatched(recordingId: number, userId: UserId, watched: boolean): Position {
        const db = getDb();
        initSchema();
        const now = Date.now();
        const row = db.prepare<[number, string, Flag, number], PositionRow>(`
            INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at)
            VALUES (?, ?, 0, ?, ?)
            ON CONFLICT(recording_id, user_id) DO UPDATE SET
                watched = excluded.watched, updated_at = excluded.updated_at
            RETURNING position_sec, watched, updated_at
        `).get(recordingId, String(userId), watched ? 1 : 0, now);
        return { position_sec: row!.position_sec, watched: !!row!.watched, updated_at: row!.updated_at };
    },

    /** Every position this login has, by recording id, for the library list. */
    positionsFor(userId: UserId): Map<number, Pick<Position, 'position_sec' | 'watched'>> {
        const db = getDb();
        initSchema();
        const map: Map<number, Pick<Position, 'position_sec' | 'watched'>> = new Map();
        for (const r of db.prepare<[string], { recording_id: number; position_sec: number; watched: Flag }>('SELECT recording_id, position_sec, watched FROM recording_positions WHERE user_id = ?').all(String(userId))) {
            map.set(r.recording_id, { position_sec: r.position_sec, watched: !!r.watched });
        }
        return map;
    },

    /**
     * #21 (C-Z, Codex round 1, high): every recording that has not failed, for the front page banners' spoiler guard: no
     * limit (the library list's 500 newest would drop an old unwatched game), its game its own else its schedule's (the
     * link read in the same query, so a failure throws and the banners fail closed), its schedule's guide slot and
     * channel identity, and this login's position. Throws when it cannot be read.
     */
    watchRows(userId: UserId): WatchRow[] {
        initSchema();
        return getDb().prepare<[string], Omit<WatchRow, 'watched'> & { watched: Flag }>(`
            SELECT r.id, r.scheduled_id, r.status, r.part, r.title, r.duration_sec, r.started_at, r.ended_at,
                   r.source_id, r.channel_item_id, COALESCE(r.sport_game_id, s.sport_game_id) AS gameId,
                   s.channel_stable_id, s.program_start, s.program_end, s.program_end_original,
                   COALESCE(p.position_sec, 0) AS position_sec, COALESCE(p.watched, 0) AS watched
            FROM recordings r
            LEFT JOIN scheduled_recordings s ON s.id = r.scheduled_id
            LEFT JOIN recording_positions p ON p.recording_id = r.id AND p.user_id = ?
            WHERE r.status <> 'failed'
        `).all(String(userId)).map(x => ({ ...x, watched: !!x.watched }));
    }
};

export {
    __resetInitForTests, initSchema, scheduled, recordings
};
