# Server 3.14.0 (builds 1113–1123): Upcoming to season's end, unfollow cancels, web cancel-only

Scope (frozen): #437 server part, #409, #417 web, #259 (no code needed: fixed in v0498, its 8 Nov test passes; stays
open for T4 at the next race).

- 1113 #409: stopping a sport or competition cancels (cancel-only) the account's team rules' pending bookings there.
- 1114 #437: `GET /api/sports/upcoming` (C-AC, flag `sportUpcoming`): near window from `/front`, season schedules and
  series calendars past 72 h, paged by cursor.
- 1115 #417: the web's cancels after Undo use `POST …/cancel`; "Record this one instead" uses `choose/checked`.

## Codex

- Round 1 (full): 2 high, 3 medium, all fixed in 1116 (#409: an adopted manual booking, a booking another rule wants,
  a waiting booking) and 1117 (#437: a partial football read cached 24 h; next-round cards past the horizon).
- Round 2 (full): 1 high (#409: bookings adopted before 3.14.0), 2 medium (web checked choice sent winners it had not
  drawn; Upcoming stale data reported complete), fixed in 1118–1120.
- Fix check on 1118–1120: 1 high (the 1118 watermark did not survive a rollback), 2 medium (a blank watermark; a
  scoreboard answer without its calendar). An Opus review graded the high real (medium likelihood) and approved the
  provenance design. Fixed in 1121 (made-by table written with the insert) and 1122.
- Fix check on 1121: 1 high (an older build's move then re-adoption matched a stale made-by entry), 1 medium (the keeper
  hand-over in two commits). Fixed in 1123 (database triggers drop the entry on any rule_id change; one transaction).
- Fix check on 1123: no high. One medium not fixed, by design: a rollback to 1121 or 1122 would lose a keeper hand-over's
  made-by entry. Those builds were never released, so they are no rollback target.

## Known and accepted

- Unfollow never cancels a booking made before 3.14.0, or by an older build after a rollback (it records as before).
- Upcoming reports `complete: false` for the one request that triggers a day-old refresh.
- WSL: 4 `recording-segments-media` tests fail on the base code too (local ffmpeg 8); `provider-pools` flakes on the
  base code (3 runs in 10 alone).

## Tests (WSL, Node 24)

Full suite after the rebase onto 3.13.0 (4d988703): 3,649 of 3,655 pass; the failures are the known ones above. `verify-build.sh`: all checks pass.
Mac gate (`scripts/mac-gate.sh --changed`): waiting for the Mac go.
