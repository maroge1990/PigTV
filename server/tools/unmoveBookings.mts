/**
 * Before going back to a server older than 4.20.0, with PigTV stopped: bookings that followed a moved game (D-97) and have not
 * started go back to the time they were made for, which that server cannot do itself. docs/OPERATIONS.md, Rollback.
 *   node server/tools/unmoveBookings.mts [path to content.db]
 */
import path from 'node:path';
import Database from 'better-sqlite3';
import appRoot from '../appRoot.mts';
import type { Note } from '../services/recordingGuideStart.mts';

const db = new Database(process.argv[2] || path.join(appRoot.DATA_DIR, 'content.db'), { fileMustExist: true });
const at = (ms: number): string => new Date(ms).toISOString();
const rows = db.prepare<[], { id: number; title: string; start: number; note: string }>(`SELECT s.id, s.title, s.program_start AS start, a.note FROM scheduled_recordings s JOIN schedule_airing a ON a.schedule_id = s.id
    WHERE s.status IN ('scheduled', 'waiting') AND COALESCE(s.cancelling, 0) = 0`).all();
const back = db.prepare("UPDATE scheduled_recordings SET program_start = ?, program_end = ?, program_end_original = NULL, status = 'scheduled', error = NULL WHERE id = ?");
let moved = 0;
db.transaction(() => {
    for (const row of rows) {
        const { made, start } = JSON.parse(row.note) as Note;
        if (!made || start !== row.start /* moved by a viewer since */ || made.start === row.start || made.end <= Date.now()) continue;
        back.run(made.start, made.end, row.id);
        console.log(`#${row.id} "${row.title}": ${at(row.start)} -> ${at(made.start)}`);
        moved++;
    }
})();
db.close();
console.log(`${moved} booking(s) put back at their first time.`);
