import roots from '../appRoot.mts';
import { keepIn } from '../services/logFiles.mts';

// Every line logged from here on is also kept in data/logs/ (services/logFiles.mts). Its own module, so index.mts can have
// it done before the next import is run: after the database check, which lets nothing touch the data folder before it.
keepIn(roots.LOGS_DIR);
