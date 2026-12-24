import roots from '../appRoot.mts';
import { getDb, isOpen } from '../db/sqlite.mts';
import { keepIn } from '../services/logFiles.mts';
import { providerValues } from '../services/logKeep.mts';

// Every line logged from here on is also kept in data/logs/ (services/logFiles.mts). Its own module, so index.mts can have
// it done before the next import is run: after the database check, which lets nothing touch the data folder before it.
// The providers' addresses and logins, so that none of them is kept. Only from a database already open: a line logged while
// it is being opened must not open it a second time (null: asked again at the next line).
keepIn(roots.LOGS_DIR, () => {
    if (!isOpen()) return null;
    const rows = getDb().prepare<[], { data: string }>('SELECT data FROM app_sources UNION ALL SELECT m3u_login FROM provider_accounts WHERE m3u_login IS NOT NULL').all();
    return providerValues(rows.map(r => JSON.parse(r.data)));
});
