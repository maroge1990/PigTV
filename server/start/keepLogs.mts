import roots from '../appRoot.mts';
import { getDb } from '../db/sqlite.mts';
import { keepIn } from '../services/logFiles.mts';
import { providerValues } from '../services/logKeep.mts';

// Every line logged from here on is also kept in data/logs/ (services/logFiles.mts). Its own module, so index.mts can have
// it done before the next import is run: after the database check, which lets nothing touch the data folder before it.
// The providers' addresses and logins are read again at most once a minute, so that none of them is kept.
let values: string[] = [], readAt = 0;
keepIn(roots.LOGS_DIR, () => {
    if (Date.now() - readAt > 60000) {
        readAt = Date.now();
        const rows = getDb().prepare<[], { data: string }>('SELECT data FROM app_sources').all();
        values = providerValues(rows.map(r => JSON.parse(r.data)));
    }
    return values;
});
