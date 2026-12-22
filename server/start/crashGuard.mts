import { install } from '../services/crashLog.mts';

// #44 (0896): an uncaught exception or unhandled rejection writes one redacted record to data/crashes.jsonl, logs one
// redacted line and exits 1, so the container's restart policy restarts PigTV (services/crashLog.mts). Its own module, so
// index.mts can have it done before the next import is run.
install();
