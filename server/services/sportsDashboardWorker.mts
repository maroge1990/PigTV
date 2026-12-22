import '../start/logFilter.mts'; // this thread has a console of its own
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { createStore } from './sportsDashboardStore.mts';
import { buildDashboard } from './sportCards.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import type { DashboardSource } from './sportsDashboardStore.mts';
import type { DashboardOptions } from './sportCards.mts';
interface Message { id: number; eventsBody: Uint8Array | string; options: DashboardOptions }
const db = new Database(workerData.databasePath, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
// Opened on the first job, once sportFront has made its tables.
let store: DashboardSource | null = null;
parentPort!.on('message', ({ id, eventsBody, options }: Message) => {
    try {
        const { events } = JSON.parse(Buffer.from(eventsBody).toString('utf8'));
        const source = store || (store = createStore(db, { readOnly: true }));
        // #425 (1.19.0): the league rosters (their dark-background badges) from this worker's own read-only database
        const rosterOf: (league: string) => unknown = league => sportsFixtures.teamsOf(league, db);
        const response = buildDashboard(source, { ...options, events, rosterOf });
        parentPort!.postMessage({ id, response });
    } catch { parentPort!.postMessage({ id, error: true }); }
});
