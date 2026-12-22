# Server dead-weight sweep (restructure phase 0b), 21 Dec 2026

Builds 1161 and 1162 (tested as 1136 and 1137, which other work took first), server 4.0.0 (major: four routes are gone). Refs #291, #468.

| What | Found | Done |
|---|---|---|
| Files | knip 6, with and without tests as entries: every `server/` file is reached | nothing to remove |
| Exports | 1 function only a test called (`compositeChannelId`); 118 exports used only inside their own file | the function is gone; the export lists shrink as each module converts to TypeScript |
| Routes | 148 operations against the PR 467/470 inventories: four called only by Apple builds before 1.18.0 | 1161 removes them (Mark: "Retire them now"). `live/stream.m3u8`, the live epoch files and the transcode segments look unused but are named in playlists: kept |
| Columns | `playlist_items` parent_id, container_extension, rating, year, added_at (and is_favorite on older databases); `categories.parent_id`: no code reads them, and no sync in the previous release writes them | 1162 drops them (Mark: "We can drop anything that's not used") |
| Tables | `sports_follow` (D-57); `channel_history`, which only the retired `/library/recent` read | 1162 drops both, and the code that noted each play (Mark: "Drop it", asked separately: it is household data) |

**Kept:** `retiredSettings` (it still filters what an older client sends), the start-up backfills (#291 item 4: they complete
rows current code writes), the relay, standby and shared-ingest switches (#291 item 1: playback path, needs production's
settings and a capture), and the keyword branches of `compileFollow` (#291 item 2: recording rules use them).
Bookkeeping columns written and never read (`updated_at`, `created_at`, `saved_at`) stay.

## Rollback rehearsal (local, real servers and `scripts/fake-provider.js`)

1. 1135 (`f938d92`) set up, synced (56 rows, 3,377 programmes), stopped; 100,000 rows of 600 bytes added.
2. 1162 started on a copy of its data: ready in 2.1 s, one line logged with what was dropped, the same guide, a sync succeeded.
3. 1135 started on 1162's data: the same guide, a sync succeeded, no error logged, `/library/recent` answers (empty).

## Codex round 1 (4d57d95 against e6325a6): no highs, two mediums, both fixed

- **The drop went ahead when the backup before it failed.** Now nothing is dropped without a copy taken by the same start;
  otherwise it all stays and the next start tries again (`unused-schema.test.js` fails on the old code).
- **Score delay was lost with `PIGTV_SPORTS_DASHBOARD=1` and fixtures off**, where name searches still apply it. The
  preferences routes keep that condition (`sports-dashboard-api.test.js`).

**Fix checks:** Codex's four narrow checks each found a medium in the handling of a *failed* backup (retries pushing the
pre-update copy out; a rollback pruning the extra copy; an interrupted first install left unmarked; the same with an empty
mark). The extra copy went: only the ordinary pre-migration copy counts, and it is retried until it succeeds. None could
reach a database a released build has marked. Left as it is: with that setting pair the Apple app hides Score delay.

## Workflow replay (`scripts/workflow-replay.js`, 22 Dec)

Main (3.16.3, 1160, 78e7d9f) against b3d210c (the clean-out, with channels, sources and guide,
sport, database and sign-in in TypeScript), 178 steps: 0 differences beyond the dropped columns and tables and the log line that names them.

A rollback is safe but does not bring the old watch history back: only the copy taken before 1162 dropped it has it.
Only the newest three such copies are kept, so copy that file elsewhere before switching builds back and forth. **Still to do before release:** the same on the Unraid rehearsal container, by digest.
