# PigTV operations

Running the container on Unraid (or anywhere else). Image: `ghcr.io/maroge1990/pigtv`.

## Deployment

Unraid box "PassyFlix", `http://192.168.1.235:3000`, container **`PigTV`**, reached over Tailscale only. Data folder on the host: `/mnt/disk1/appdata/pigtv/data` (→ `/app/data`; back it up before a risky deploy). It is the folder `/mnt/user/appdata/pigtv/data` shows, mapped by its disk since 24 Dec 2026: through Unraid's shared folders the database read 5 to 7 times slower. While PigTV runs, open its database by the disk path only: SQLite's locks may not meet across the two. Unraid's Appdata Backup lists `/mnt/disk1/appdata/pigtv` as an allowed source, or it would skip PigTV's data. **Recordings:** host path `/mnt/remotes` → container `/app/recordings`, Access Mode **Read/Write - Slave** (an SMB share that mounts late or reconnects then appears inside the container); the recordings folder setting is `/app/recordings/SERVER01_Video/Recordings`. A plain bind of the share's subfolder went stale and showed Unraid's 1 MB tmpfs. Mark deploys (Unraid → Docker → PigTV → **Force Update**); env vars are set on the same Edit page.

**Image tags (D-45, D-58).** CI builds, tests and pushes `:latest` and `:sha-<commit>` for every green push to `main`; the
rig follows `:latest`. Production's template points at **`ghcr.io/maroge1990/pigtv:release`**, which only
`.github/workflows/release.yml` moves: on a `v*` git tag or a manual run, it points `:release` (and `:v<build>`) at the
image CI already built for that commit of `main`. Nothing is rebuilt, so production gets the bytes the rig ran.
**Since 14 Nov production's container runs `:latest` by Mark's choice (D-58):** a Force Update takes the newest green
push; `:release` stays as the named version to roll back to.

**Release (Claude, on Mark's go-ahead):** `gh workflow run release.yml -f version=v0477 -f commit=<sha>` (or push the
tag `v0477` on that commit); the run's summary names the image. A docs-only commit has no image: release the last one
that built. **Deploy (Mark):** Unraid → Docker → PigTV → Force Update, then `curl -s http://192.168.1.235:3000/api/version`
shows the released build. A redeploy ends every session. With nothing released since the last Force Update, a Force
Update changes nothing.

**Rollback:** release the previous version again (`gh workflow run release.yml -f version=v0476 -f commit=v0476`), then
Force Update; `git revert` the bad commits on `main`. In a hurry, the template can point at `:v<build>` directly.
Since 0552 the fixture refresh no longer writes `sport_fixtures` (#272, the table is kept):
a build from before 0552 then classifies live/replay from that table's last rows, bounded by their own stored window and
age, until its first fixture pass (the first look at Sport, or a sport recording rule, runs it).
A table an earlier build writes never changes shape (#272: 0549–0552 added a column to `sports_score_history`, which every
earlier build inserts into positionally, so a rollback from those builds loses the score store; 0553 moves the column to
`sports_score_confirmed` and drops it at open). Roll back from 0553 or later, never from 0549–0552 straight to an older build.
Rolling back below server 3.16.1 within 24 h of a password change: the older build knows only browser sign-ins' own 24 h
expiry, not the change (paired devices stay revoked). Roll back once 24 h have passed since the change; if it can't wait,
stop the container and move `data/auth-secret` aside first (or set a new `JWT_SECRET`): everyone signs in and pairs again.
Larger sizes of a few older logos can stay missing on the older build; the usual size still works, and 3.16.1 or later
brings them back.

Rolling back below server 4.20.0: a booking that followed a moved game (D-97) stays at its new time, and the older server cannot
take it back if the game returns to its first time. Stop the container, then put those still to come back at their first time:
`docker run --rm -v /mnt/disk1/appdata/pigtv/data:/app/data --entrypoint node <the 4.20.x image> server/tools/unmoveBookings.mts`
(it prints each one). A game that is still at its new time must then be booked again by hand.

Rolling back below the release with D-102 (web sign-ins kept on the server): everyone signs in again on the web, once. Paired devices are not affected.

Rolling back to 4.25.3 or older while a device is being paired: a code approved but not yet collected gives that device a sign-in
that does not work. Wait ten minutes after the last pairing, or pair it again afterwards.

Rolling back below server 4.25.0: a rule's booking moved to the home broadcast (D-101) and not yet begun is cancelled and booked
again on the channel the older server prefers. No game is lost; one already recording stays where it is (rehearsed, 25 Dec 2026).

Rolling back below server 3.8.0 drops game rules made from a team schedule for games not yet in the catalogue (Record on a
banner game weeks ahead), and the older server refuses to make them again. Before rolling back, list them:
`docker exec PigTV node -e "const d=new (require('better-sqlite3'))('/app/data/content.db',{readonly:true});console.table(d.prepare(\"SELECT id,game_id,match,datetime(game_start/1000,'unixepoch') AS start FROM recording_rules WHERE kind='game' AND game_start IS NOT NULL\").all())"`.
Back on 3.8.0 or later, press Record on each again. On the older server, Record on each only once its game is on the Sport page
(the catalogue holds it, a week or so ahead).
Rolling back below the release that keeps the lineup when another provider is put first (`providerPromotion.arrived`, #15): the older
build can't record a booking left on an M3U provider that is a backup now (#525). Before rolling back, look in Recordings for bookings on
the old provider's channels and book them again on the main one's, or put the old provider first and wait until it has synced.

Rolling back below server 3.16.2: the older build deletes a postponed game's rule 36 h after its old date and does not record it
if it is played meanwhile. Nothing to do first: the rule comes back by itself once 3.16.2 or later runs again (table `postponed_rules`).
Rolling back below server 4.4.0: the older build does not follow a game that has just moved, and can record its old time while the
guide lists it. Before you roll back, look in Recordings for a rule (a team, one game) whose game moved in the last days and
delete it, which cancels its bookings (switching it off does not: they would still record). Then stop the server, start the older
version, and add the rule again once the guide lists the new time. A "Record every
game" rule of a whole competition goes by the guide alone there, and one marked `noFixtures` records again.

**Stream renewal (D-81):** always on with In-stream recovery (D-92; a value stored by an older server no longer
counts). To stop it without a rollback, turn In-stream recovery off (Settings → Playback; applies to new plays).

**Sync interval (Mark's setting, Settings → "Sync channels and guide every"):** 12 h is enough. A scheduled sync skips a
playlist or guide that has not changed (#237), so a shorter interval mostly costs downloads; `PIGTV_DEBUG_SYNC=1` brings
back the sync's heap and progress lines for a fault.

## Running as a normal user (PUID / PGID)

The server no longer runs as root. The entrypoint (`docker/entrypoint.sh`) starts as root only to
prepare folders, then drops to `PUID:PGID` and `exec`s node, so `docker stop` (SIGTERM) still reaches
the server and in-progress recordings are closed cleanly.

- Defaults: `PUID=99`, `PGID=100` (Unraid's `nobody:users`). Both are optional.
- `PUID=0` runs as root with no drop (escape hatch; logged).
- At start it fixes ownership of the container's own folders only (`/app/data`, `/app/transcode-cache`,
  `/app/config`), and only when something is wrong, so normal restarts are cheap.
- It never changes ownership of `/app/recordings`. That is a network share and may be huge or refuse
  `chown`. It only tries to create and delete a file there as the runtime user.
- VAAPI: if `/dev/dri/renderD128` or `card*` is owned by a non-root group, the user joins that group.
  A root-group device works if it is world read/write (Unraid's default).

### Unraid template additions

Add two optional Variables to the `PigTV` container template:

| Name | Key | Default |
|------|-----|---------|
| User ID | `PUID` | `99` |
| Group ID | `PGID` | `100` |

Nothing else changes: `/mnt/disk1/appdata/pigtv/data` -> `/app/data`, `/mnt/remotes` -> `/app/recordings`
(Read/Write - Slave), the transcode tmpfs, and the `/dev/dri` device stay as they are.

**Icon and WebUI:** the image carries `net.unraid.docker.icon` and `net.unraid.docker.webui` labels (0208). If the
template's own Icon URL field is set it wins; to set it by hand use
`https://raw.githubusercontent.com/maroge1990/PigTV/main/public/img/brand/web-dark-512.png`.

## First deploy of the non-root image: checklist

1. Force Update the container. Check the log. Expect, in order:
   - `[entrypoint] fixing ownership of /app/data to 99:100` (first start only; later starts do not print it)
   - `[entrypoint] VAAPI: adding device group(s) ...` (only if the render node has a non-root group)
   - `[entrypoint] recordings folder /app/recordings is writable by 99:100`
   - `[entrypoint] starting as 99:100`, then `PigTV server running on ...`
2. Open Status in the web app: the recordings folder should be OK, and VAAPI/ffmpeg encoders listed.
3. Start a live channel with hardware transcoding and confirm it still uses VAAPI.
4. If the log says `user 99:100 cannot write to the recordings folder <path>`: the SMB share does not let
   that user write. Either give that user write access on the share (Unraid: Shares -> SMB security, or
   the remote mount's UID/GID options), or set `PUID`/`PGID` to a user that can. Everything except
   recording works meanwhile; the Status page keeps reporting the folder problem.
5. If the log says a `/dev/dri` device is root-only, fix the host device permissions or set `PUID=0`.
6. Rolling back: set `PUID=0`, or pull the previous image tag.

## Health check

`GET /api/health` is unauthenticated and returns `{ "ok": true, "db": true, "recordingsFolder": true, "recorder": true }`.
`recordingsFolder` is the last periodic check held in memory (`null` before the first one), so a call
never touches the share. A bad recordings folder does not fail the check (restarting would not fix a
share); only an unusable database returns 503. `recorder` is `false` while the recorder cannot start (a full disk
or a busy database at the first start of a new build): nothing records, and it is tried again every 30 s until it runs
(`services/recorderStart.mts`, #653); Status says why. The image `HEALTHCHECK` calls it every 30 s; Unraid shows
the container as healthy/unhealthy.

## Logs

The container's own log goes with every update (the container is made anew), so PigTV also keeps what it logs in
`data/logs/` (on Unraid `/mnt/user/appdata/pigtv/data/logs/`): one file a day, `pigtv-YYYY-MM-DD.log`, days and times in
UTC, for 30 days. The folder stays under 200 MB: a day keeps 50 MB at most and says when it is full, and the oldest days
go first. The files are readable by their owner only, and a folder or file that is a link is not written to.

The kept copy holds less than the container's log: the first line of each message, an error as its name, code and place,
no objects' contents and no raw ffmpeg output. Addresses, hosts, logins, tokens and the providers' own names and passwords
are removed before a line is written (best effort, so treat the files as admin-only). A separate process does the writing:
a disk that stops answering loses lines, never a recording or a play. A start refused because the database is too old is
only in the container's own log. A weekly appdata backup can keep the files: they are small and capped. They are not in
the database backups.

## Crashes and restarts

PigTV does not keep itself running after an unexpected error (#44). On an uncaught exception or unhandled rejection it
writes one record to `data/crashes.jsonl` (time, build, error name, the error message, the top stack frames, uptime, how many plays and recordings were active; the newest 50 are kept), logs one
`[Crash] <kind>: <name>: <message>` line and exits with code 1. Bringing it back is the **container's restart policy**:
PigTV adds no delay or retry of its own, so a crash loop costs one short file line per start and the container's own
back-off. After a restart the log says `[Crash] Started after a crash: N in the last 24 h ...`, and the Status page shows
a **Restarts** line (count in the last 24 h, the last one's time and error name) until a day has passed. Nothing is sent
anywhere: no alert, no outbound connection.

The error message in the record is redacted on a best-effort basis: addresses, logins in addresses, and anything that
looks like a password, token, cookie or `Bearer`/`Basic` value are removed, and it is cut at 300 characters. A secret
quoted with nothing like that around it would not be recognised. The file is in the data folder (owner-only), and the
Status page shows only the error's name: treat `crashes.jsonl` as admin-only, like the backups.

**Check once (Mark):** the repo does not hold the Unraid template, so its restart policy is not known here. The README's
compose example has `restart: unless-stopped`; the image has no restart policy of its own, and an unhealthy
`HEALTHCHECK` does not restart a container.
1. Unraid → Docker → PigTV → Edit, switch on Advanced View.
2. In **Extra Parameters**, make sure `--restart=unless-stopped` is there (add it if not), then Apply.
3. To prove it: from the Unraid terminal, `docker exec PigTV pkill -9 node`, wait a minute, and check the container is
   running again.

## Diagnose without SSH

**Download newest backup** (#45; Settings → Status → Database backups; admin only: the normal sign-in, a viewer
gets 403, no sign-in 401; `GET /api/status/backup/latest`): the newest file in `data/backups` (normally a `.db.gz`), after
a warning that it contains the providers' logins. One download at a time (429 meanwhile). The log gets `[Audit] Backup
downloaded by <account> at <time>: <file name>, <bytes> bytes`. Restore it as in "Restore" below. The server log itself
is still read with `docker logs PigTV`.

## Slow requests

The log carries one `slow request: <METHOD> <route pattern> <status> <ms> ms <bytes> bytes` line for each request that took
at least `PIGTV_SLOW_REQUEST_MS` (default 1000; `0` turns it off). It names the route pattern, never the URL, query or ids;
streams, HLS and recording media (`EXCLUDED_ROUTES` in `server/services/slowRequestLog.mts`) are slow by design and never logged.

A recording has lines of its own (`services/recordingSendLog.mts`, #542): `[Recordings] #216 is ready to play` for each play, then
nothing while its file is sent normally. `media.mp4 of #216: …` names a first byte that took 3 s or more, a player that left with
nothing sent, a 503, or an answer the server cut, with the reason. No such line after a play that never started: the server began
sending in time, or refused it (401, 404, 409, 412 and 416 leave no line), or the player left within 3 s. Look at the player or the
network first (a pause in the read shorter than 20 s is not logged).

## App alerts

The app's own alerts (C-AD) need Apple's push key: a key for this app only, production only. Copy the file as Apple names it,
`AuthKey_<key id>.p8`, into `data/push/`, readable by the server's user alone, and set `PIGTV_PUSH_TEAM_ID` in the container's
settings. The server finds it within a minute; no restart is needed for the file. It is in no database backup, log line or answer:
keep it out of any copy of the data folder that leaves the house. If it leaks, revoke it in the Apple account and put a new
one in its place; devices need not register again. The addresses Apple gave the devices are in the database and its backups; without
the key nobody can send to them. A key file other users can read is made private, or refused when that cannot be done. `[Alerts]` lines say when Apple refuses the key or cannot be reached
(`api.push.apple.com`, port 443, outgoing only); `DeviceTokenNotForTopic` there means
`PIGTV_PUSH_TOPIC` is not the app's own id: the devices are kept and tried again each hour.

## Backup

```
docker exec PigTV sh scripts/backup-db.sh
```

Writes an application-consistent, compact copy (`VACUUM INTO`, safe while the server runs; 0489), gzipped (#43), to
`/app/data/backups/content-<timestamp>-<reason>.db.gz`. On Unraid that is `/mnt/disk1/appdata/pigtv/data/backups/`.

**Automatic (0213, R12):** the server takes the same copy itself, `pre-migration` before a new build opens the database
(so a failed migration can be undone) and `nightly` once a day; the Status page lists them. Each copy is checked
(`quick_check`) before it counts, and a gzipped one is read back against the copy's checksum first. The pre-migration
copy is written as a plain `.db` (it runs before the server listens) and stays so: a copy is never rewritten once written,
only removed by the retention below. `PIGTV_DB_BACKUPS=0`
turns both off. A pre-migration copy that failed is tried again at the next start (1162); unused columns and tables are
dropped only by a start that made one. The copies are only `content.db`: keep `data/auth-secret` and the container settings too. A backup holds
the providers' logins: its files are readable by their owner only.

**What is kept (#43):** after each new copy: the newest 3 `pre-migration` copies (one per build change, kept apart, so
a same-day manual or nightly copy never replaces them); among the other copies, the newest of each of the 7 most recent
days that have one and the newest of each of the 4 most recent weeks (ISO weeks, UTC); and always the newest copy. Older
`.db` files are read the same way; a `.db` and a `.db.gz` of the same name (left by 0897-0900) count as one copy. Only regular files count: a link is ignored.
A copy that could not be confirmed on disk and not removed either (the disk went read-only) stays as
`<name>.unconfirmed`, or under its name beside a `<name>.pending` file: neither counts as a backup. Once the disk answers,
the next run renames such a file `.unconfirmed` (so an older build never lists it either), removed 7 days later. Status
says when a failed attempt left a file behind.

**Not during plays:** a nightly copy falls due a day after the newest backup. It does not start while a play or a
recording is active; it runs at the first check (every 5 minutes) after they end, and 6 hours after it fell due it runs
anyway (on a worker thread). The 6 hours count from the newest backup's time, so a restart does not reset them. A copy
that fails is tried again after 5 minutes, then 10, 20... up to an hour. Settings → Status → Database backups says
when one is waiting, ran late or failed.

The copies sit on the appdata disk: copy `backups/` off the box now and then (a same-disk copy does not survive the
disk). Settings → Status → Database backups → **Download newest backup** is one way (see "Diagnose without SSH").

**Segmented recordings (0218, R3; always on since 0494, D-48):** recordings in progress live in
`/app/data/recordings-work/` (on Unraid `/mnt/disk1/appdata/pigtv/data/recordings-work/`) until their MP4 is on the
share. Leave room in appdata for the longest recording (twice that while an HEVC one is watched from the start), and
exclude `recordings-work/` from any appdata backup: it is large and short-lived. Never delete it by hand while Status lists
something in it: a recording that waits for the share is only there. Status →
"Segmented recordings (appdata)" says what is still there (recording, being finished, waiting for the share, failed).

## Restore

Nothing is overwritten until the backup has been checked, and each attempt keeps the database it replaced in a folder of
its own. On the Unraid terminal (after a bad deploy, use the newest `pre-migration` copy and point the container back at
the previous image first):

1. Stop the container (Unraid → Docker → PigTV → Stop).
2. Go to the data folder and make a new rollback folder named with the date and time:
   `cd /mnt/disk1/appdata/pigtv/data && R=before-restore-$(date +%Y%m%d-%H%M%S) && mkdir "$R"`
3. Copy the live database and whichever of its side files exist into it, and list what was saved:
   `for f in content.db content.db-wal content.db-shm; do [ -e "$f" ] && cp -p "$f" "$R/"; done; ls -l "$R"`.
   `content.db` must be in the list; if it is not, stop here.
4. Check the chosen backup and only then put it in place. First set `IMAGE=` to what the container's Edit page has as its
   Repository. Then paste this as one block, with the backup's file name in `B`
   (a `.db.gz`, or a plain `.db` from before 0897 or a `pre-migration` copy). Each step must pass before the next runs:
   an empty or missing file, a damaged one, or one without PigTV's tables (`meta`, `app_sources`, `app_users`,
   `playlist_items`) stops it, and the live database is moved only after it prints `OK to restore`.
   ```
   cd /mnt/disk1/appdata/pigtv/data && B="backups/content-<timestamp>-<reason>.db.gz" && (
     set -e
     rm -f restore.db
     test -s "$B"
     case "$B" in *.gz) gunzip -t "$B"; gunzip -c "$B" > restore.db ;; *) cp "$B" restore.db ;; esac
     test -s restore.db
     docker run --rm -v "$PWD":/app/data --entrypoint node "$IMAGE" -e "
       const db = new (require('better-sqlite3'))('/app/data/restore.db', { readonly: true, fileMustExist: true });
       const names = new Set(db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(r => r.name));
       const ok = db.pragma('quick_check', { simple: true }) === 'ok'
         && ['meta', 'app_sources', 'app_users', 'playlist_items'].every(t => names.has(t));
       process.exit(ok ? 0 : 1);"
     echo "OK to restore"
     rm -f content.db-wal content.db-shm
     mv restore.db content.db
     chown 99:100 content.db
     echo "Restored: start the container."
   )
   ```
   If `OK to restore` does not appear, do nothing more: the live database was not touched; delete `restore.db` and try
   an older backup.
5. Start the container and check the log and the Status page. Write down the folder name (`echo "$R"`).

**Web sign-ins after a restore.** One that was signed out after the backup was made, and used in the seven days before the restore, is good
again. To end them all: change the password, or before the start `docker run --rm -v /mnt/disk1/appdata/pigtv/data:/app/data --entrypoint node <image> -e "new (require('better-sqlite3'))('/app/data/content.db').exec('DELETE FROM web_sign_ins')"`.

**Recordings after a restore.** The list is as old as the backup; the files on the share are as they were. So:
- A recording made after the backup keeps its file on the share, but is not in the list, and PigTV cannot add it back. Play it from the share.
- One deleted after the backup is listed again without a file: delete it again.
- One that was running when the backup was made shows as failed; if it finished later, its file is on the share.
- Pieces in `recordings-work/` of a recording the backup does not know are kept there as `kept-rec-<number>-<time>` (#570; the log says
  so). Each `e<n>` folder in it plays from its `archive.m3u8` in VLC. Delete the folder when it is not needed.
  A leftover folder with footage but no mark of this database is kept the same way, also one from before build 1213 whose
  recording was deleted. Nothing limits how much they take, and only the log and this folder list them.
- At a start, a folder whose mark is another recording's is kept the same way. The recording that had its number goes on without
  what it had recorded so far (its gap says how much), or shows as failed if its time was over. While a mark cannot be read, nothing is
  recorded into, made from or deleted in that folder; it is looked at again.

**Rolling back that restore** (from the same folder, `before-restore-<date-time>`):

1. Stop the container, then `cd /mnt/disk1/appdata/pigtv/data && R=before-restore-<date-time>` (the name from step 5).
2. Confirm the saved database is there: `ls -l "$R/content.db"`. If it is not, stop here and ask for help.
3. Remove the live database and any side file the saved set does not have:
   `rm -f content.db; for f in content.db-wal content.db-shm; do [ -e "$R/$f" ] || rm -f "$f"; done`
4. Copy the saved set back: `cp -p "$R"/content.db* . && chown 99:100 content.db*`, then start the container.

Delete the `before-restore-*` folder once the database you kept is fine.

**Oldest database (D-57):** this version opens a database last opened by build 0476 or later. An older backup, or a
data folder from before 0213 or with a `db.json` from before 0135, stops the start: the log says `[Database] Not
started` and what it found, and nothing in the data folder is changed. With auto-restart on, the container then starts
and stops again in a loop: harmless, the log shows the same message each time. The way through, on Unraid:

1. Stop the container (Unraid → Docker → PigTV).
2. On its Edit page, change the repository from `ghcr.io/maroge1990/pigtv:release` to `ghcr.io/maroge1990/pigtv:v0502`
   and apply.
3. Start it once and wait until the Status page loads (v0502 upgrades the database).
4. Stop it.
5. Change the repository back to `ghcr.io/maroge1990/pigtv:release` and apply.
6. Start it and check the log and Status page.

`Not started` with "could not be opened" is not about age: check the file's owner (the `chown` in the restore steps
above) and that no other PigTV uses the folder. "Not a database or is damaged" means: restore a backup as above.

## Media toolchain

0306 prepares a pinned FFmpeg/ffprobe 9.0.2 image and matching Linux CI recipe. Require its final-candidate tests before
deploying, then check both tool versions and the host hardware path. Local Docker/image validation has not run. Build,
acceptance and rollback details: [architecture/playback.md](architecture/playback.md#media-toolchain) and
[TESTING.md](TESTING.md#ci-and-the-media-toolchain); the original write-up is
[archive/MEDIA-TOOLCHAIN.md](archive/MEDIA-TOOLCHAIN.md).
