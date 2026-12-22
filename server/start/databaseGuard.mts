import { exitIfUnsupported } from '../services/dbMinimum.mts';
import { databasePath } from '../db/sqlite.mts';

// D-57: a database older than this version supports stops the start here, before anything touches the data folder. Its
// own module, so index.mts can have it done before the next import is run.
exitIfUnsupported(databasePath());
