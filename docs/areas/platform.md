# Platform

Start-up, the database, sign-in, settings, status, and what tests and builds the server.

| Looking for | File |
|---|---|
| Start-up order | `server/index.mts` (its first imports are the order), `server/start/` |
| Version and build number | `server/version.mts`, `package.json` |
| Tables and migrations | `server/db/sqlite.mts`, `server/db/recordingsDb.mts` |
| Sources, settings, users | `server/db.mts`, `server/routes/settings.mts`, `server/retiredSettings.mts` |
| Sign-in, devices, who may end a session | `server/auth.mts`, `server/authSecret.mts`, `server/routes/{auth,devices}.mts`, `server/services/{deviceAuth,webSignIn,sessionAccess,rateLimit}.mts` |
| The error handler, gzip | `server/services/{serverErrors,compressionFilter}.mts` |
| What a client may use | `server/routes/info.mts` (flags); `services/serverId.mts` (the lasting id) |
| Status page | `server/routes/status.mts`, `server/services/{channelHealth,playbackEvents,playbackInterruptions,loopDelay}.mts` |
| Crashes, backups, alerts, slow requests | `server/services/{crashLog,dbBackup,dbMinimum,notify,slowRequestLog}.mts` |
| Alerts on the iPhone and iPad (C-AD) | `routes/alerts.mts`; `services/alerts.mts` (what is told, once), `alertGames.mts`, `alertRecordings.mts`, `alertNoChannel.mts`, `alertSystem.mts` (about what), `alertRecorder.mts` (sent without the database), `alertWords.mts` (names without a result), `alertDevices.mts` (devices, switches), `pushSend.mts`, `pushKey.mts` (Apple) |
| API shapes | `api/openapi.yaml` (large: `grep -n '^  /api' api/openapi.yaml`, then read one path); `api/generated/` is built, never read or edited |
| Tests to run, gates, CI | `scripts/test-impact.js`, `scripts/mac-gate.sh`, `scripts/verify-build.sh`, `.github/workflows/` |

**Read as needed:** [`architecture/typescript.md`](../architecture/typescript.md) before converting or adding a module ·
[`OPERATIONS.md`](../OPERATIONS.md) for deploy, backup and restore · [`TESTING.md`](../TESTING.md) for tiers and tools ·
[`CLIENT-CONTRACT.md`](../CLIENT-CONTRACT.md) §1 before touching a flag.

**Tests** (`node --test test/<name>`):
- Database: `db-*`, `lookup-plans*`, `unused-schema*`
- Sign-in: `auth-*`, `access*`, `device-*`, `pairing-*`, `password-*`, `rate-limit*`, `stream-auth*`
- Status and logs: `status*`, `health*`, `crash-record*`, `notify*`, `slow-request-log*`, `client-events*`
- App alerts: `alerts*`
- Contract: `openapi-contract*`, `contract-golden*` (a changed answer: `GOLDEN_UPDATE=1`, and say why in the contract)
- Structure: `module-boundaries*`, `typescript*`, `app-root*`, `api-404*`, `compression-filter*`
- The test tools themselves: `test-impact*`, `ci-test-plan*`, `fake-provider*`, `fake-scores*`, `workflow-replay*`

**Watch for:** some tests copy only `server/` into a sandbox, so what the database needs at open must be fail-safe
(AGENTS.md › Gotchas). Sign-in and redaction always need the Codex review.
